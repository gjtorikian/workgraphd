import { it, expect, beforeEach, afterEach, describe } from "vitest";
import { scratch, seed, stored, type Scratch } from "../testStore.ts";
import { Journal, hash } from "./journal.ts";
import { Observer, eventsOf } from "./observer.ts";
import { validator } from "./commands.ts";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";
import { findDatabase, closeAllStores, addComment } from "../store.ts";
import { coerceFile } from "../registry.ts";
import { fileURLToPath } from "node:url";

let tmp: Scratch,
  dir: string,
  id: string,
  old: string,
  plan: string,
  port: number;
let server: ChildProcess | undefined;
let base: string, headers: Record<string, string>, hostId: string;
const cli = fileURLToPath(new URL("../../bin/workgraphd", import.meta.url));
function start(active = false, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(
    process.execPath,
    [cli, "serve", active ? "--active" : "--observer"],
    {
      env: {
        ...process.env,
        WORKGRAPHD_CONFIG_DIR: tmp.root,
        WORKGRAPHD_STATE_DIR: path.join(tmp.root, "state"),
        WORKGRAPHD_PORT: String(port),
        WORKGRAPHD_SANDBOX: tmp.root,
        PATH: tmp.root + ":" + process.env.PATH,
        ...env,
      },
    },
  );
  return child;
}
async function up(active = false, env: NodeJS.ProcessEnv = {}) {
  const child = (server = start(active, env));
  let error = "";
  child.stderr!.on("data", (x) => (error += x));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (line) => {
      if (String(line).includes("http://")) resolve();
    });
    child.once("exit", () => reject(Error("Unexpected exit " + error)));
  });
  const p = JSON.parse(
    fs.readFileSync(path.join(tmp.root, "profile.json"), "utf8"),
  );
  hostId = p.hostId;
  base = p.endpoint;
  headers = {
    authorization: "Bearer " + fs.readFileSync(p.tokenPath, "utf8").trim(),
    "content-type": "application/json",
  };
}
async function stop() {
  if (server && server.exitCode === null && server.signalCode === null) {
    const done = once(server, "exit");
    server.kill();
    await done;
  }
  server = undefined;
}
const get = (route: string) =>
  fetch(base + route, { headers }).then((r) => r.json()) as Promise<any>;
const post = async (body: unknown) => {
  const res = await fetch(base + "/commands", {
    headers,
    method: "POST",
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
function check(schema: string, body: unknown) {
  const test = validator(schema);
  expect(test(body), JSON.stringify(test.errors)).toBe(true);
}
beforeEach(async () => {
  tmp = scratch();
  dir = tmp.repo("demo");
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  port = (listener.address() as { port: number }).port;
  listener.close();
  const decision = {
    workgraph_phase: "escalated",
    workgraph_lifecycle_version: 1,
    workgraph_decision_pending: true,
    workgraph_decision_id: "d17",
    workgraph_decision_question: "Keep v1 working?",
  };
  id = seed(dir, { title: "Format", status: "blocked", metadata: decision });
  const url = "https://github.com/example/demo/pull/12";
  old = seed(dir, {
    title: "Merged",
    metadata: {
      ...decision,
      workgraph_phase: "escalated",
      workgraph_lifecycle_version: 1,
      pwui_source_url: url,
    },
  });
  plan = seed(dir, {
    title: "Plan",
    metadata: {
      workgraph_phase: "plan_review",
      workgraph_lifecycle_version: 1,
    },
  });
  addComment(
    dir,
    plan,
    'workgraph-plan plan {"steps":[{"description":"Add tests"}]}',
  );
  const config = coerceFile({
    projects: [{ id: "demo", path: dir, name: "Demo" }],
    checks: { demo: { command: "true", setup: null } },
  });
  fs.writeFileSync(
    path.join(tmp.root, "registry.json"),
    JSON.stringify(config),
  );
  const at = new Date().toISOString();
  fs.writeFileSync(
    path.join(tmp.root, "pull-requests.json"),
    JSON.stringify({
      pullRequests: [{ url, state: "MERGED", mergedAt: at, checkedAt: at }],
    }),
  );
  for (const bin of ["pi", "gh"])
    fs.writeFileSync(
      path.join(tmp.root, bin),
      "#!/bin/sh\ntouch '" + tmp.root + "/spawned'\nexit 1\n",
      { mode: 0o700 },
    );
});
afterEach(async () => {
  await stop();
  tmp.cleanup();
});
describe("boot and control", () => {
  it("observes without jobs or store writes, checks auth and refuses a second owner", async () => {
    closeAllStores();
    const file = findDatabase(dir)!,
      before = fs.readFileSync(file);
    await up();
    expect((await fetch(base + "/work")).status).toBe(401);
    expect(
      (
        await fetch(base + "/work", {
          headers: { ...headers, origin: "https://wrong.invalid" },
        })
      ).status,
    ).toBe(403);
    const snap = await get("/work");
    check("Snapshot", snap);
    expect(
      snap.issues.filter((i: any) => i.attention?.kind === "decision"),
    ).toHaveLength(1);
    expect(
      snap.issues.every(
        (i: any) => i.target.issueId !== old && !i.actions.length,
      ),
    ).toBe(true);
    expect((await post({})).status).toBe(403);
    expect((await once(start(true), "exit"))[0]).not.toBe(0);
    const ws = new WebSocket(base.replace("http:", "ws:") + "/changes", {
      headers,
    });
    const frame = JSON.parse(String((await once(ws, "message"))[0]));
    check("Change", frame);
    expect(frame.topic).toBe("ready");
    ws.close();
    await stop();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.existsSync(path.join(tmp.root, "spawned"))).toBe(false);
  }, 15000);
  it("serializes two devices, persists a stopped project, and recovers the same receipt", async () => {
    await up(true);
    const snap = await get("/work");
    check("Snapshot", snap);
    const archived = (await get("/work?include=all")).issues.find(
      (i: any) => i.target.issueId === old,
    );
    expect(archived.displayState).toBe("done");
    expect(archived.attention).toBeUndefined();
    expect(archived.actions).not.toContain("answer");
    const issue = snap.issues.find((i: any) => i.target.issueId === id);
    const stopResult = await post({
      hostId,
      commandId: randomUUID(),
      action: {
        kind: "stop-coordinator",
        projectId: "demo",
        version: snap.projects[0].version,
      },
    });
    expect(stopResult.body.state).toBe("applied");
    const req = {
      hostId,
      commandId: randomUUID(),
      action: {
        kind: "answer",
        decisionId: "d17",
        target: issue.target,
        instructions: "Keep v1",
      },
    };
    expect(
      (await post({ ...req, action: { ...req.action, extra: "bad" } })).status,
    ).toBe(400);
    const [a, b] = await Promise.all([
      post(req),
      post({ ...req, commandId: randomUUID() }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const applied = a.status === 200 ? a : b;
    check("Receipt", applied.body);
    expect(applied.body.warnings[0]).toContain("stopped");
    expect(stored(dir, id).metadata.workgraph_decision_pending).toBe(false);
    const target = snap.issues.find((i: any) => i.target.issueId === plan);
    const approval = {
      kind: "approve-plan",
      target: target.target,
      planId: target.attention.planId,
    };
    expect(
      (
        await post({
          hostId,
          commandId: randomUUID(),
          action: { ...approval, planId: "other" },
        })
      ).status,
    ).toBe(409);
    expect(
      (await post({ hostId, commandId: randomUUID(), action: approval }))
        .status,
    ).toBe(200);
    expect(stored(dir, plan).metadata.workgraph_plan_approved).toBe(true);
    await stop();
    await up(true);
    expect((await get("/work")).projects[0].autoPaused).toBe(true);
    expect(
      (await post({ ...req, commandId: applied.body.commandId })).body,
    ).toEqual(applied.body);
    expect(
      (
        await post({
          ...req,
          action: { ...req.action, instructions: "Changed" },
        })
      ).body.code,
    ).toBe("id_conflict");
    expect(fs.existsSync(path.join(tmp.root, "spawned"))).toBe(false);
  }, 15000);
});
it("replays past the activity ring, distinguishes roles, retires old cursors and guards unknown commands", () => {
  const file = path.join(tmp.root, "state.db");
  let j = new Journal(file, () => {});
  const key = {
    projectId: "p",
    issueId: id,
    runId: "r",
    executionId: "e",
    role: "reviewer",
  };
  const at = new Date(Date.now() - 3 * 86400000).toISOString();
  const row = {
    at,
    kind: "message",
    summary: "\u001b[2J token=ghp_abcdefghijkl",
  };
  const t = j.append(key, row, "working", "0");
  for (let n = 1; n < 255; n++)
    j.append(key, { ...row, summary: String(n) }, "working", String(n));
  j.append({ ...key, executionId: "e2" }, row, "failed");
  j.append({ ...key, runId: "r2" }, row, "finished");
  const cmd = randomUUID();
  j.reserve(
    {
      hostId: "h",
      commandId: cmd,
      state: "pending",
      summary: "pending",
      results: [],
      warnings: [],
    },
    "digest",
    "scope",
  );
  j.close();
  j = new Journal(file, () => {});
  j.append(key, row, "working", "0");
  expect(j.executions("p", id)).toHaveLength(3);
  const page = j.page(t, 0, 100);
  check("EventPage", page);
  expect(page.events[0].summary).not.toMatch(/ghp_|\x1b/);
  expect(j.page(t, 100, 500).events).toHaveLength(155);
  expect(j.receipt(cmd)?.body.state).toBe("unknown");
  expect(j.unknown()).toHaveLength(1);
  j.prune(Date.now());
  expect(() => j.page(t, 0, 1)).toThrow("expired");
  j.append(key, row, "working", "0");
  expect(j.page(t, 255, 1).events).toEqual([]);
  j.close();
});
it("holds partial session lines and preserves only allowlisted public messages", () => {
  const key = {
    projectId: "demo",
    issueId: id,
    runId: "r",
    executionId: "e",
    role: "implementer",
  };
  const j = new Journal(":memory:", () => {}),
    o = new Observer(j);
  const root = path.join(tmp.piHome, "sessions");
  fs.mkdirSync(root);
  const file = path.join(root, "demo.jsonl");
  const msg = {
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "Public" },
      ],
    },
  };
  fs.writeFileSync(file, JSON.stringify(msg) + "\n" + JSON.stringify(msg));
  o.read(key, file);
  o.read(key, file);
  const t = hash("demo", id, "r", "e");
  expect(j.page(t, 0, 100).events).toHaveLength(1);
  fs.appendFileSync(file, "\n");
  o.read(key, file);
  expect(j.page(t, 0, 100).events).toHaveLength(2);
  expect(JSON.stringify(eventsOf(msg))).not.toContain("private");
  const link = path.join(root, "link.jsonl");
  fs.symlinkSync(file, link);
  expect(() => o.read(key, link)).toThrow();
  j.close();
});

it.each([false, true])(
  "resolves and deduplicates one PR without writing to GitHub (review only %s)",
  async (isolated) => {
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "-q", dir]);
    execFileSync("git", [
      "-C",
      dir,
      "remote",
      "add",
      "origin",
      "https://github.com/example/demo.git",
    ]);
    const url = "https://github.com/example/demo/pull/91";
    const head = "a".repeat(40);
    const pr = JSON.stringify({
      url,
      number: 91,
      headRefName: "topic",
      headRepositoryOwner: { login: "example" },
      headRepository: { name: "demo" },
      headRefOid: head,
      state: "OPEN",
      title: "Example",
    });
    fs.writeFileSync(
      path.join(tmp.root, "gh"),
      `#!/bin/sh
echo "$1 $2" >> "${tmp.root}/gh.log"
case "$1 $2" in
"pr list"|"pr view") echo '${pr}' ;;
"pr diff") echo "+ example" ;;
*) exit 1;;
esac
`,
    );
    fs.writeFileSync(
      path.join(tmp.root, "pi"),
      `#!/bin/sh
echo "$*" >> "${tmp.root}/pi.log"
cat > "${tmp.root}/pi-input"
echo '{"type":"tool_execution_start","toolName":"read","toolCallId":"x","args":{"path":"example.ts"}}'
echo '{"type":"tool_execution_end","toolName":"read","toolCallId":"x","result":{"content":[{"type":"text","text":"OK"}]}}'
echo '{"type":"message_end","message":{"role":"assistant","model":"fake","content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"One finding"}]}}'
`,
    );
    await up(
      true,
      isolated
        ? {
            WORKGRAPHD_REVIEW_URL: url,
            WORKGRAPHD_REVIEW_HEAD: head,
            WORKGRAPH_STORE: "repo",
          }
        : {},
    );
    if (isolated) {
      const meta = await get("/meta");
      expect(meta.commands).toEqual(["review", "review-again"]);
      expect(meta.capabilities).toContain("review-session");
      const snap = await get("/work");
      const pending = snap.issues.find((i: any) => i.target.issueId === id);
      expect(pending.actions).toEqual([]);
      for (const action of [
        {
          kind: "answer",
          target: pending.target,
          decisionId: "d17",
          instructions: "Wrong project",
        },
        {
          kind: "start-coordinator",
          projectId: "demo",
          version: snap.projects[0].version,
        },
        { kind: "review", projectId: "demo", url: url + "1", headSha: head },
      ])
        expect(
          (await post({ hostId, commandId: randomUUID(), action })).status,
        ).toBe(403);
      expect(fs.existsSync(path.join(tmp.root, "pi.log"))).toBe(false);
      expect(fs.existsSync(path.join(tmp.root, "gh.log"))).toBe(false);
    }
    const targets = await get(
      "/review-targets?headRepository=example%2Fdemo&branch=topic",
    );
    expect(targets).toEqual([{ projectId: "demo", url, headSha: head }]);
    const action = { ...targets[0], kind: "review" };
    expect(
      (
        await post({
          hostId,
          commandId: randomUUID(),
          action: { ...action, headSha: "b".repeat(40) },
        })
      ).status,
    ).toBe(isolated ? 403 : 409);
    const reply = await post({ hostId, commandId: randomUUID(), action });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const pathToCard = "/projects/demo/issues/" + reply.body.results[0].issueId;
    let d = await get(pathToCard);
    for (let n = 0; n < 60 && !d.review; n++) {
      await wait(50);
      d = await get(pathToCard);
    }
    check("Detail", d);
    expect(d.review).toBe("One finding");
    if (isolated) {
      expect(d.issue.actions).toEqual(["review", "review-again"]);
      for (const action of [
        {
          kind: "merge",
          target: d.issue.target,
          headSha: head,
          confirmed: true,
        },
        {
          kind: "review-again",
          target: d.issue.target,
          projectId: "demo",
          url,
          headSha: head,
        },
      ]) {
        const unsafe = await post({
          hostId,
          commandId: randomUUID(),
          action,
        });
        expect(unsafe.status).toBe(403);
      }
    }
    expect(d.issue.pullRequest.headSha).toBe(head);
    const page = await get("/traces/" + d.executions[0].traceId + "/events");
    check("EventPage", page);
    expect(
      page.events.some(
        (e: any) => e.kind === "tool-end" && e.toolCallId === "x",
      ),
    ).toBe(true);
    expect(JSON.stringify(page)).not.toContain("private");
    const again = await post({ hostId, commandId: randomUUID(), action });
    expect(again.body.results.at(-1).outcome).toBe("review-done");
    const args = fs.readFileSync(path.join(tmp.root, "pi.log"), "utf8");
    expect(args.match(/--no-session/g)).toHaveLength(1);
    expect(args).toContain(
      "--no-extensions --no-mcp --tools read,grep,find,ls",
    );
    if (isolated) {
      const feedback = {
        ...action,
        kind: "review-again",
        target: d.issue.target,
        instructions: "Check optional callers",
      };
      const request = { hostId, commandId: randomUUID(), action: feedback };
      expect(
        (
          await post({
            ...request,
            action: { ...feedback, headSha: "f".repeat(40) },
          })
        ).status,
      ).toBe(403);
      const sent = await post(request);
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      expect((await post(request)).body).toEqual(sent.body);
      for (let n = 0; n < 60; n++) {
        await wait(50);
        d = await get(pathToCard);
        if (
          d.executions.length === 2 &&
          d.issue.attention?.kind === "review-ready"
        )
          break;
      }
      expect(d.executions).toHaveLength(2);
      expect((await post({ ...request, commandId: randomUUID() })).status).toBe(
        409,
      );
      const stdin = fs.readFileSync(path.join(tmp.root, "pi-input"), "utf8");
      expect(stdin).toContain("Check optional callers");
      expect(stdin).toContain("One finding");
      expect(stdin).toContain("+ example");
      const argv = fs.readFileSync(path.join(tmp.root, "pi.log"), "utf8");
      expect(argv).not.toContain("Check optional callers");
      expect(argv.match(/--no-session/g)).toHaveLength(2);
    }
    expect(fs.readFileSync(path.join(tmp.root, "gh.log"), "utf8")).not.toMatch(
      /merge|review/,
    );
  },
  15000,
);

it("limits Rex approval and squash merge to a confirmed, current review with passing checks", async () => {
  const url = "https://github.com/example/demo/pull/91";
  const head = "a".repeat(40);
  const card = (link: string, state = "done") =>
    seed(dir, {
      title: "Review",
      metadata: {
        pwui_source_url: link,
        pwui_review_queue: "1",
        pwui_review_state: state,
        workgraphd_review_head: head,
      },
    });
  const reviewed = card(url),
    other = card(url + "1"),
    running = card(url, "running");
  const pr = {
    url,
    headRefOid: head,
    state: "OPEN",
    isDraft: false,
    reviewDecision: "REVIEW_REQUIRED",
    mergeStateStatus: "BLOCKED",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "types",
        status: "COMPLETED",
        conclusion: "SUCCESS",
      },
      { __typename: "StatusContext", state: "SUCCESS" },
    ],
  };
  const file = (name: string) => path.join(tmp.root, name);
  const write = (fields: object) =>
    fs.writeFileSync(file("pr.json"), JSON.stringify({ ...pr, ...fields }));
  fs.writeFileSync(
    file("gh"),
    `#!/bin/sh
cd "${tmp.root}"
case "$1 $2" in
  "pr view") cat pr.json ;;
  "repo view") echo '{"squashMergeAllowed":true,"viewerDefaultMergeMethod":"MERGE"}' ;;
  "api repos/example/demo/pulls/91/reviews")
    echo "$*" >> writes
    cp after.json pr.json
    echo '{}' ;;
  "api repos/example/demo/pulls/91/merge")
    echo "$*" >> writes
    echo '${JSON.stringify({ ...pr, state: "MERGED", mergedAt: new Date().toISOString() })}' > pr.json
    echo '{"merged":true}' ;;
  *) exit 1 ;;
esac
`,
  );
  await up(true, {
    WORKGRAPHD_REVIEW_URL: url,
    WORKGRAPHD_REVIEW_HEAD: head,
    WORKGRAPHD_REVIEW_MERGE: "1",
    WORKGRAPH_STORE: "repo",
  });
  expect((await get("/meta")).commands).toEqual([
    "review",
    "review-again",
    "merge",
  ]);
  const issue = async (id: string) =>
    (await get("/projects/demo/issues/" + id)).issue;
  const { actions, target } = await issue(reviewed);
  expect(actions).toContain("merge");
  const merge = { kind: "merge", target, headSha: head, confirmed: true };
  const send = (fields = {}) =>
    post({ hostId, commandId: randomUUID(), action: { ...merge, ...fields } });
  expect((await send({ confirmed: false })).status).toBe(400);
  expect((await send({ headSha: "b".repeat(40) })).status).toBe(403);
  expect(
    (await send({ target: { ...target, version: "changed" } })).status,
  ).toBe(409);
  for (const id of [other, running]) {
    const invalid = await issue(id);
    expect(invalid.actions).not.toContain("merge");
    expect((await send({ target: invalid.target })).status).toBe(409);
  }
  for (const invalid of [
    { headRefOid: "b".repeat(40) },
    { isDraft: true },
    { statusCheckRollup: [] },
    {
      statusCheckRollup: [
        { ...pr.statusCheckRollup[0], conclusion: "FAILURE" },
      ],
    },
    { statusCheckRollup: [{ __typename: "StatusContext", state: "PENDING" }] },
  ]) {
    write(invalid);
    const refusal = await send();
    expect(refusal.body.receipt.state, JSON.stringify(refusal.body)).toBe(
      "rejected",
    );
  }
  expect(fs.existsSync(file("writes"))).toBe(false);
  write({});
  fs.writeFileSync(
    file("after.json"),
    JSON.stringify({ ...pr, headRefOid: "b".repeat(40) }),
  );
  const changed = await send();
  expect(changed.body.receipt.state).toBe("partial");
  expect(changed.body.message).toContain("Approved on GitHub");
  const writes = () =>
    fs.readFileSync(file("writes"), "utf8").trim().split("\n");
  expect(writes()).toHaveLength(1);
  expect(writes()[0]).toContain("event=APPROVE -f commit_id=" + head);
  write({ reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" });
  const request = { hostId, commandId: randomUUID(), action: merge };
  const done = await post(request);
  expect(done.body.summary, JSON.stringify(done.body)).toBe("merged");
  expect(await post(request)).toEqual(done);
  expect(writes()).toHaveLength(2);
  expect(writes()[1]).toContain(
    "--method PUT -f sha=" + head + " -f merge_method=squash",
  );
  expect((await issue(reviewed)).actions).toEqual([]);
  expect((await issue(reviewed)).pullRequest.state).toBe("MERGED");
}, 15000);

it("keeps each public block once and respects project metadata-only history", () => {
  const j = new Journal(":memory:", () => {}, new Set(["limited"])),
    o = new Observer(j);
  const x = {
    issueId: id,
    workflowRunId: "r",
    executionId: "e",
    role: "reviewer",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Details" },
        {
          type: "toolCall",
          name: "read",
          id: "c1",
          arguments: { path: "/example" },
        },
      ],
    },
  };
  for (const p of ["limited", "full"]) {
    o.child(p, x);
    o.child(p, x);
    const trace = j.page(hash(p, id, "r", "e"), 0, 10);
    expect(trace.events.map((e) => e.summary)).toEqual(
      p === "limited"
        ? ["Metadata only", "Metadata only"]
        : ["Details", "/example"],
    );
  }
  j.close();
});

describe("daily operation", () => {
  const submit = (action: object, commandId = randomUUID()) =>
    post({ hostId, commandId, action });
  function checkout() {
    const root = tmp.repo("new repo");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync(
      "git",
      ["remote", "add", "origin", "git@github.com:example/new.git"],
      { cwd: root },
    );
    return root;
  }
  it("changes the live registry once, fences stale and busy removals and preserves files", async () => {
    const root = checkout(),
      marker = path.join(root, "keep");
    fs.writeFileSync(marker, "mine");
    const add = { kind: "project-add", path: root };
    await up(true);
    const key = randomUUID();
    const accepted = await submit(add, key);
    expect(accepted.status).toBe(200);
    check("Receipt", accepted.body);
    expect(await submit(add, key)).toEqual(accepted);
    expect((await submit(add)).status).toBe(409);
    expect((await submit({ ...add, path: tmp.repo("invalid") })).status).toBe(
      400,
    );
    expect((await submit({ ...add, path: process.cwd() })).status).toBe(403);
    const { projects } = await get("/work");
    expect(projects).toHaveLength(2);
    const fresh = projects.find((p: any) => p.name === "new repo");
    expect(fresh.githubRepository).toBe("example/new");
    const remove = ({ projectId, version }: any) => ({
      kind: "project-remove",
      projectId,
      version,
      confirmed: true,
    });
    const action = remove(fresh);
    expect((await submit({ ...action, confirmed: false })).status).toBe(400);
    expect((await submit({ ...action, version: "stale" })).status).toBe(409);
    expect(
      (await submit(remove(projects.find((p: any) => p.projectId === "demo"))))
        .status,
    ).toBe(409);
    expect((await submit(action)).status).toBe(200);
    expect(fs.readFileSync(marker, "utf8")).toBe("mine");
    expect((await get("/work")).projects).toHaveLength(1);
    expect((await submit(add)).status).toBe(200);
    expect((await submit(action)).status).toBe(409);
    await stop();
    await up(true);
    expect((await get("/work")).projects).toHaveLength(2);
  });
  it("filters search results by exact origin, returns partial failures and never imports", async () => {
    const root = checkout();
    const gh = path.join(tmp.root, "gh");
    fs.writeFileSync(
      gh,
      `#!/bin/sh
if [ "$1" = search ]; then
  case "$2:$3" in
    prs:--review-requested=@me) echo '[{"url":"https://github.com/EXAMPLE/new/pull/3","title":"Review"},{"url":"https://github.com/example/other/pull/2","title":"Other"}]'; exit 0 ;;
    issues:--assignee=@me) echo '[{"url":"https://github.com/example/new/issues/7","title":"Assigned"},{"url":"https://github.com/example/new/pull/4","title":"Wrong kind"}]'; exit 0 ;;
  esac
fi
exit 1
`,
    );
    await up(true);
    await submit({ kind: "project-add", path: root });
    const before = await get("/work");
    const found = await get("/discover");
    check("Discovery", found);
    expect(found.items.map((x: any) => x.title)).toEqual([
      "Review",
      "Assigned",
    ]);
    expect((await get("/discover?kind=reviews")).items).toHaveLength(1);
    expect((await get("/discover?kind=assigned")).items[0].title).toBe(
      "Assigned",
    );
    expect((await get("/discover?kind=bad")).code).toBe("invalid_request");
    fs.writeFileSync(
      gh,
      fs.readFileSync(gh, "utf8").replace("issues:--assignee=@me", "missing"),
    );
    expect((await get("/discover")).warnings[0]).toContain("assigned");
    expect((await get("/discover?kind=assigned")).code).toBe("unavailable");
    expect((await get("/work")).issues).toEqual(before.issues);
    expect((await get("/meta")).slackLastSeen).toBeUndefined();
    await fetch(base + "/work", {
      headers: { ...headers, "x-workgraph-client": "slack" },
    });
    expect((await get("/meta")).slackLastSeen).toBeTruthy();
  });
  it("keeps observers read only", async () => {
    await up();
    expect((await submit({ kind: "project-add", path: dir })).status).toBe(403);
    expect((await get("/discover")).code).toBe("forbidden");
    expect(fs.existsSync(path.join(tmp.root, "spawned"))).toBe(false);
  });
});
