// End-to-end operator rehearsal with an isolated registry and no live providers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline/promises";
import {
  query,
  scratch,
  seed,
  stored,
  writeTestCapacity,
} from "../server/testStore.ts";
import { closeAllStores } from "../server/store.ts";
import { coerceFile } from "../server/registry.ts";
import { Journal } from "../server/v1/journal.ts";

const [client, device] = process.argv.slice(2);
if (
  !client ||
  !path.isAbsolute(client) ||
  (device && device !== "--rex" && !path.isAbsolute(device))
)
  throw Error(
    "Provide an absolute workg binary and optionally --rex for device testing",
  );
process.umask(0o077);
const tmp = scratch(),
  dir = tmp.repo("demo"),
  root = tmp.root;
const capacity = writeTestCapacity(root);
const daemon = fileURLToPath(new URL("../bin/workgraphd", import.meta.url));
const profile = path.join(root, "profile.json");
const platformUrl = "https://github.com/example/platform/pull/17";
const env = {
  HOME: root,
  PATH: [root, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
  WORKGRAPH_STORE: "repo",
  PWUI_PI_HOME: tmp.piHome,
  WORKGRAPHD_CONFIG_DIR: root,
  WORKGRAPHD_STATE_DIR: path.join(root, "state"),
  WORKGRAPHD_SANDBOX: root,
};
const run = (program, args, input, vars = env) =>
  execFileSync(program, args, {
    cwd: dir,
    env: vars,
    input,
    encoding: "utf8",
    timeout: 125000,
  });
const work = (args, payload) =>
  JSON.parse(
    run(
      client,
      ["--profile", profile, "--json", ...args],
      payload && JSON.stringify(payload),
    ),
  );
const write = (file, text) =>
  fs.writeFileSync(path.join(root, file), text, { mode: 0o700 });
let child, reader, binding, lines;
const rex =
  process.env.WORKG_REX_BIN ||
  "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
const onRex = (args) =>
  run(
    rex,
    [
      "--autostart=false",
      ...(process.env.WORKG_REX_SERVER
        ? ["-S", process.env.WORKG_REX_SERVER]
        : []),
      ...args,
    ],
    undefined,
    process.env,
  );
async function ask(message) {
  process.stdout.write(message + " ");
  const next = await lines.next();
  if (next.done) return "q";
  return next.value.trim().toLowerCase();
}
// The script and the Inbox can both accept an answer. Only trust a durable
// receipt that the sample decision itself recorded. A canceled picker and
// a lost reply must never cause a second submission.
function answered(id) {
  const row = stored(dir, id);
  const commandId = row.metadata.workgraphd_command;
  if (row.metadata.workgraph_decision_pending !== false || !commandId) return;
  const receipt = work(["command", commandId]);
  if (receipt.state === "pending")
    throw Error("Answer pending. Do not submit it again.");
  return receipt;
}
function closeInbox() {
  if (!binding) return;
  try {
    // Rex keeps an empty session after closing its last block. Only end
    // sessions that still contain exactly our own disposable monitor.
    const { blocks } = JSON.parse(
      onRex(["block", "ls", "-s", binding.session, "--json"]),
    );
    if (blocks.length === 1 && blocks[0].block_id === binding.block) {
      onRex(["session", "kill", binding.session]);
    } else if (blocks.some((b) => b.block_id === binding.block)) {
      onRex(["block", "close", "-s", binding.session, binding.block]);
    }
  } catch {
    console.log(
      "Could not close the temporary Inbox. It may already be closed.",
    );
  }
  binding = undefined;
}
async function start() {
  child = spawn(
    process.execPath,
    ["--import", capacity, daemon, "serve", "--active"],
    {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  await Promise.race([
    once(child.stdout, "data", { signal: AbortSignal.timeout(15000) }),
    once(child, "exit").then(() => {
      throw Error("Unexpected daemon exit");
    }),
  ]);
}
async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
}

async function waitForReview(ref) {
  const deadline = Date.now() + 20_000;
  do {
    const shown = work(["show", ref]);
    if (shown.review && shown.issue.attention?.kind === "review-ready") return;
    await delay(100);
  } while (Date.now() < deadline);
  throw Error(`Sample review did not finish for ${ref}`);
}
// Load the real bot adapters only when given a local checkout. All inputs,
// the seen file and the recipient belong to the disposable rehearsal.
async function exerciseBot(checkout, issueId, url) {
  const load = (file) =>
    import(pathToFileURL(path.resolve(checkout, file)).href);
  const { createBoardWatch } = await load("board-watch.ts");
  const { boardReactionsConfig, createBoardReactions } =
    await load("board-reactions.ts");
  const messages = [],
    imports = [];
  const endpoint = JSON.parse(fs.readFileSync(profile, "utf8")).endpoint;
  assert.equal(endpoint, "http://127.0.0.1:" + env.WORKGRAPHD_PORT + "/api/v1");
  const localFetch = (target, init) => {
    assert(target.startsWith(endpoint + "/"));
    if (target === endpoint + "/commands" && init.method === "POST")
      imports.push(JSON.parse(init.body).commandId);
    return fetch(target, { ...init, redirect: "error" });
  };
  const config = {
    profile,
    url: endpoint,
    stateFile: path.join(root, "seen.json"),
    user: "UDEMO",
    ...boardReactionsConfig({
      WORKG_PROFILE: profile,
      BOT_BOARD_REVIEW_EMOJI: "demo_review",
      BOT_BOARD_WORK_EMOJI: "demo_work",
    }),
  };
  const client = {
    conversations: {
      replies: async () => ({ messages: [{ ts: "1", text: url }] }),
      open: async () => ({ ok: true, channel: { id: "DDEMO" } }),
    },
    chat: {
      postMessage: async (msg) => {
        messages.push(msg);
        return { ok: true, ts: "2" };
      },
    },
    reactions: {
      get: async ({ timestamp }) => ({
        ok: true,
        message:
          timestamp === "1"
            ? { ts: timestamp, text: url }
            : {
                ts: timestamp,
                text:
                  timestamp === "4"
                    ? "From Slack: " + platformUrl
                    : "Write a checklist",
                user: timestamp === "2" ? config.user : "UOTHER",
              },
      }),
      add: async () => {
        throw Error("Unexpected Slack write");
      },
    },
  };
  const options = {
    config,
    client,
    fetch: localFetch,
    allowedUsers: new Set([config.user]),
  };
  // A decision already announced by the legacy watcher stays silent.
  write(
    "seen.json",
    JSON.stringify({ keys: ["demo/" + issueId + ":decision"] }),
  );
  const watch = createBoardWatch(options);
  const checkSeen = () => {
    const ids = work(["inbox"]).issues.flatMap((i) =>
      i.attention ? [i.attention.attentionId] : [],
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(config.stateFile, "utf8")).keys,
      ids.sort(),
    );
  };
  assert.equal(await watch.poll(), 0);
  checkSeen();
  const receive = (ts = "1") =>
    createBoardReactions(options).handle({
      user: config.user,
      reaction: config.review,
      event_ts: ts + ".2",
      item: { type: "message", channel: "CDEMO", ts },
    });
  assert.equal(await receive(), "imported");
  assert.equal(imports.length, 1);
  const first = work(["command", imports[0]]);
  assert.equal(first.results.at(-1).outcome, "review-queued");
  // The CLI will resolve this same PR next. Let the simulated Slack review
  // settle so its completion cannot invalidate the CLI's preview mid-submit.
  await waitForReview("demo/" + first.results[0].issueId);
  return {
    async ready(ref) {
      assert.equal(ref, "demo/" + first.results[0].issueId);
      assert.equal(await watch.poll(), 1);
      checkSeen();
      assert.equal(messages.length, 1);
      assert.equal(
        messages[0].text,
        `The board needs you: Review example/demo#91 (${first.results[0].issueId})`,
      );
      assert.equal(messages[0].blocks[0].text.text, messages[0].text);
    },
    async restart() {
      assert.equal(await receive(), "imported");
      assert.deepEqual(imports, [imports[0]]);
      assert.deepEqual(work(["command", imports[0]]), first);
      assert.equal(work(["inbox", "--all"]).issues.length, 2);
      assert.equal(await createBoardWatch(options).poll(), 0);
      checkSeen();
      assert.equal(messages.length, 1);
      for (const [ts, mode] of [
        ["2", "standalone"],
        ["3", "inspect"],
      ]) {
        const event = {
          user: config.user,
          reaction: config.work,
          event_ts: ts + ".1",
          item: { type: "message", channel: "CDEMO", ts },
        };
        const before = imports.length;
        const preview = createBoardReactions({ ...options, preview: true });
        assert.equal(await preview.handle(event), "preview");
        assert.equal(imports.length, before);
        const adapter = createBoardReactions(options);
        assert.equal(await adapter.handle(event), "imported");
        assert.equal(await adapter.handle(event), "imported");
        assert.equal(imports.length, before + 1);
        const receipt = work(["command", imports.at(-1)]);
        const id = receipt.results[0].issueId;
        const getTask = () =>
          work(["inbox", "--all"]).issues.find(
            (issue) =>
              issue.target.projectId === "tasks" && issue.target.issueId === id,
          )?.task;
        for (let i = 0; i < 50 && getTask()?.state !== "delivered"; i++)
          await delay(100);
        assert.equal(getTask()?.mode, mode);
        assert.equal(getTask()?.state, "delivered");
        assert.deepEqual(getTask()?.paths, []);
      }
      assert.equal(messages.length, 1);
      console.log(
        "Passed bot handover, duplicate delivery across restart and silent scratch intake for both authors.",
      );
    },
    async workspace() {
      // A second repository is known only by nickname. Exercise the same
      // preview that the Rex picker uses, then queue through the Slack adapter.
      const remote = tmp.repo("platform");
      run("git", ["init", "-q", remote]);
      run("git", [
        "-C",
        remote,
        "-c",
        "user.name=Example",
        "-c",
        "user.email=dev@example.com",
        "commit",
        "-qm",
        "Sample base",
        "--allow-empty",
      ]);
      run("git", [
        "-C",
        remote,
        "remote",
        "add",
        "origin",
        "git@github.com:example/platform.git",
      ]);
      const preview = () => work(["run", "--preview", platformUrl]).choices[0];
      assert.equal(preview().label, "Private review · patch only");
      const name = "sample monorepo";
      assert.equal(
        work(["workspaces", "add", remote, "--name", name]).state,
        "applied",
      );
      const [row] = work(["workspaces"]);
      assert.equal(row.path, remote);
      assert.equal(row.name, name);
      assert.equal(row.review, true);
      assert.equal(row.githubRepository, "example/platform");
      assert.ok(preview().action.workspaceVersion);
      const watcher = createBoardWatch({
        ...options,
        config: { ...config, stateFile: path.join(root, "named-seen.json") },
      });
      assert.equal(await watcher.poll(), 0);
      const before = imports.length;
      assert.equal(await receive("4"), "imported");
      assert.equal(await receive("4"), "imported");
      assert.equal(imports.length, before + 1);
      const receipt = work(["command", imports.at(-1)]);
      const show = () => work(["show", "tasks/" + receipt.results[0].issueId]);
      for (let i = 0; i < 50 && !show().result; i++) await delay(100);
      const detail = show();
      assert.equal(detail.result, "Sample finding");
      assert.equal(detail.issue.task.mode, "inspect");
      assert.equal(detail.issue.task.reviewContext.kind, "local");
      assert.deepEqual(detail.issue.task.paths, [remote]);
      assert.equal(await watcher.poll(), 1);
      assert.equal(
        messages.at(-1).text,
        `The board needs you: Review example/platform#17 (${receipt.results[0].issueId})`,
      );
      assert.equal(await watcher.poll(), 0);
      assert.equal(work(["inbox"]).projects.length, 1);
      assert.equal(work(["workspaces", "remove", name]).state, "applied");
      assert.deepEqual(work(["workspaces"]), []);
      assert.equal(preview().label, "Private review · patch only");
      assert.deepEqual(fs.readdirSync(remote), [".git"]);
      console.log(
        "Passed on-demand read-only Slack review, one compact DM and alias removal without subscription.",
      );
    },
  };
}

// Compare the exact operator actions emitted by the shell and the native
// picker before exercising the handoff on a disposable local repository.
async function exerciseReviewEdits(platform) {
  const source = tmp.repo("edits");
  const git = (...args) => run("git", ["-C", source, ...args]).trim();
  git("init", "-q");
  git(
    "-c",
    "user.name=Example",
    "-c",
    "user.email=dev@example.com",
    "commit",
    "-qm",
    "Reviewed commit",
    "--allow-empty",
  );
  git("remote", "add", "origin", "git@github.com:example/platform.git");
  const head = git("rev-parse", "HEAD");
  write("platform.json", JSON.stringify({ ...platform, headRefOid: head }));
  work(["workspaces", "add", source, "--name", "sample docs"]);
  const diagnostic = "Why is " + platformUrl + " failing?";
  const homePath = "~/" + path.relative(root, source);
  for (const description of [
    diagnostic,
    diagnostic + " dir is at " + homePath,
    "Why does CI on " + platformUrl + " fail? The dir is " + homePath,
    diagnostic + " --cwd " + homePath,
  ]) {
    const [choice] = work(["run", "--preview", description]).choices;
    assert.equal(choice.action.description, description);
    assert.equal(choice.action.mode, "inspect");
    assert.deepEqual(choice.action.paths, [source]);
    assert.match(choice.label, /GitHub checks/);
  }
  const queued = work(["review", platformUrl]);
  const ref = "tasks/" + queued.results[0].issueId;
  const show = (id) => work(["show", id]);
  for (let i = 0; i < 50 && !show(ref).result; i++) await delay(100);
  const { issue } = show(ref);
  assert.ok(issue.actions.includes("review-edits"));
  const before = work(["inbox"]);
  const question = {
    hostId: before.hostId,
    target: issue.target,
    instructions: "Why did this fail?",
  };
  assert.equal(work(["rex", "edit-preview"], question).askOnly, true);
  const instructions = "Handle all the MEDIUM/LOW work";
  const fromRex = work(["rex", "edit-preview"], { ...question, instructions });
  assert.equal(fromRex.startLocal, true);
  assert.equal(
    work(["rex", "edit-preview"], { ...question, instructions, explicit: true })
      .startLocal,
    false,
  );
  const fromCLI = work(["fix", ref, instructions, "--preview"]);
  assert.deepEqual(fromRex.action, fromCLI.action);
  assert.deepEqual(
    work(["follow", ref, instructions, "--preview"]).action,
    fromCLI.action,
  );
  assert.equal(fromCLI.action.instructions, instructions);
  assert.equal(fromCLI.action.kind, "review-edits");
  assert.equal(fromRex.action.headSha, head);
  assert.equal(fromRex.location, source);
  assert.equal(work(["inbox"]).issues.length, before.issues.length);
  const receipt = work(["fix", ref, instructions, "--yes"]);
  assert.equal(receipt.state, "applied");
  const edit = "tasks/" + receipt.results[0].issueId;
  assert.notEqual(edit, ref);
  // The empty repo has no test runner. Stop at the check question, before
  // implementation, without calling a real model or any external service.
  for (let i = 0; i < 50 && show(edit).issue.task.state !== "decision"; i++)
    await delay(100);
  const task = show(edit);
  assert.deepEqual(task.issue.task.editSource, {
    issueId: issue.target.issueId,
    headSha: head,
  });
  assert.equal(task.issue.task.mode, "workflow");
  assert.equal(task.issue.task.state, "decision");
  assert.match(task.result, /\/check/);
  const again = work(["follow", ref, instructions, "--yes"]);
  assert.equal(again.results[0].outcome, "existing");
  assert.equal(again.results[0].issueId, receipt.results[0].issueId);
  assert.equal(work(["inbox"]).issues.length, before.issues.length + 1);
  assert.notEqual(task.workspace, source);
  assert.equal(
    run("git", ["-C", task.workspace, "rev-parse", "HEAD"]).trim(),
    head,
  );
  assert.deepEqual(show(ref).issue.target, issue.target);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(work(["inbox"]).projects.length, before.projects.length);
  console.log(
    "Passed private review, matching Rex and shell previews, and isolated local edits.",
  );
}

async function rehearse() {
  if (device) {
    const doctor = JSON.parse(
      run(client, ["rex", "doctor", "--json"], undefined, process.env),
    );
    // Older invocations supply the Lua path. Verify the installed action
    // matches that source instead of running it as a clientless Lua script.
    if (
      device !== "--rex" &&
      createHash("sha256").update(fs.readFileSync(device)).digest("hex") !==
        doctor.bundle
    )
      throw Error(
        "The supplied Lua file differs from the installed workg bundle. Rebuild workg and run workg rex install.",
      );
    const { actions } = JSON.parse(onRex(["actions", "--json"]));
    if (
      !doctor.installed ||
      !actions.some((a) => a.name === "workgraph_rehearsal")
    )
      throw Error(
        "Update workg and run workg rex install before testing native prompts.",
      );
  }
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  env.WORKGRAPHD_PORT = String(listener.address().port);
  listener.close();
  run("git", ["init", "-q", "-b", "topic"]);
  run("git", [
    "remote",
    "add",
    "origin",
    "https://github.com/example/demo.git",
  ]);
  const id = seed(dir, {
    title: "Sample decision · keep compatibility?",
    status: "blocked",
    metadata: {
      workgraph_phase: "escalated",
      workgraph_lifecycle_version: 1,
      workgraph_decision_pending: true,
      workgraph_decision_id: "d17",
      workgraph_decision_question: "Sample only · keep v1 working?",
    },
  });
  closeAllStores();
  write(
    "registry.json",
    JSON.stringify(
      coerceFile({
        projects: [{ id: "demo", name: "Rehearsal", path: dir }],
        steps: { prReview: { auto: false, extra: "", skills: [] } },
        checks: { demo: { command: "true", setup: null } },
      }),
    ),
  );
  const pr = {
    url: "https://github.com/example/demo/pull/91",
    number: 91,
    headRefName: "topic",
    headRepositoryOwner: { login: "example" },
    headRepository: { name: "demo" },
    headRefOid: "a".repeat(40),
    state: "OPEN",
    title: "Sample pull request",
  };
  const platform = {
    ...pr,
    url: platformUrl,
    number: 17,
    headRepository: { name: "platform" },
    body: "Sample pull request description",
    baseRefName: "main",
  };
  write("platform.json", JSON.stringify(platform));
  write(
    "gh",
    [
      "#!/bin/sh",
      'if [ "$2" = view ] && [ "$3" = "' + platformUrl + '" ]; then',
      '  cat "$HOME/platform.json"',
      "  exit 0",
      "fi",
      'case "$1 $2" in',
      "  'pr list'|'pr view') echo '" + JSON.stringify(pr) + "' ;;",
      "  'pr diff') echo '+ sample change' ;;",
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  write(
    "pi",
    [
      "#!/bin/sh",
      'case " $* " in *" --no-session "*) ;; *) exit 1;; esac',
      'if [ "$WORKGRAPHD_REVIEW_REPO" = "$HOME/platform" ]; then',
      '  test "$PWD" != "$HOME/platform" || exit 1',
      '  test -n "$WORKGRAPHD_REVIEW_COMMIT" || exit 1',
      '  case " $* " in *" --tools repo_read,repo_list,repo_search "*) ;; *) exit 1;; esac',
      "  prompt=$(cat)",
      '  case "$prompt" in *"From Slack:"*) exit 1;; esac',
      '  case "$prompt" in *"Sample pull request description"*) ;; *) exit 1;; esac',
      '  case "$prompt" in *"+ sample change"*) ;; *) exit 1;; esac',
      "fi",
      "cat <<'END'",
      ...[
        {
          type: "tool_execution_start",
          toolCallId: "read-1",
          toolName: "read",
          args: { path: "example.ts" },
        },
        {
          type: "tool_execution_end",
          toolCallId: "read-1",
          toolName: "read",
          result: { content: [{ type: "text", text: "Example" }] },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            model: "sample",
            content: [{ type: "text", text: "Sample finding" }],
          },
        },
      ].map((e) => JSON.stringify(e)),
      "END",
      "",
    ].join("\n"),
  );
  run(process.execPath, [daemon, "project", "pause", "demo"]);
  const journal = new Journal(
    path.join(env.WORKGRAPHD_STATE_DIR, "state.db"),
    () => {},
  );
  journal.append(
    {
      projectId: "demo",
      issueId: id,
      runId: "sample",
      executionId: "attempt-1",
      role: "implementer",
    },
    {
      kind: "tool-end",
      tool: "check",
      toolCallId: "check-1",
      outcome: "failed",
      summary: "Sample compatibility test failed",
      at: new Date().toISOString(),
    },
    "interrupted",
  );
  journal.close();
  await start();
  const meta = work(["doctor"]);
  assert(meta.commands.includes("review"));
  const bot = process.env.WORKGRAPHD_REHEARSAL_BOT
    ? await exerciseBot(process.env.WORKGRAPHD_REHEARSAL_BOT, id, pr.url)
    : undefined;
  const result = work(["review", "this"]);
  assert.equal(result.state, "applied");
  const ref = "demo/" + result.results[0].issueId;
  await waitForReview(ref);
  assert(work(["tools", ref]).events.some((e) => e.kind === "tool-end"));
  await bot?.ready(ref);
  if (!device) {
    // The same gestures on a managed PR should keep its project and checks.
    const { target } = work(["show", ref]).issue;
    const request = { hostId: meta.hostId, target, instructions: "Why?" };
    assert.equal(work(["rex", "edit-preview"], request).askOnly, true);
    const question = work([
      "follow",
      ref,
      "How should I handle the MEDIUM findings?",
      "--preview",
    ]);
    assert.equal(question.action.kind, "review-again");
    assert.deepEqual(question.action.target, target);
    const instructions = "Handle all the MEDIUM/LOW work";
    const rex = work(["rex", "edit-preview"], { ...request, instructions });
    const shell = work(["fix", ref, instructions, "--preview"]);
    assert.equal(rex.startLocal, true);
    assert.deepEqual(
      work(["follow", ref, instructions, "--preview"]).action,
      shell.action,
    );
    assert.equal(rex.action.kind, "follow-up");
    assert.deepEqual(rex.action.target, target);
    assert.deepEqual(rex.action, shell.action);
    assert.equal(rex.location, ref);
  }
  const snapshot = work(["inbox"]);
  const target = snapshot.issues.find((x) => x.target.issueId === id).target;
  const req = {
    hostId: snapshot.hostId,
    commandId: randomUUID(),
    action: {
      kind: "answer",
      decisionId: "d17",
      target,
      instructions: "Preserve compatibility.",
    },
  };
  let receipt;
  if (device) {
    const opened = JSON.parse(
      run(client, ["--profile", profile, "rex", "open", "--json"], undefined, {
        ...process.env,
        WORKG_REX_REHEARSAL: "1",
      }),
    );
    assert(
      opened.hostId === meta.hostId &&
        opened.session &&
        opened.block &&
        opened.ref === "inbox",
    );
    binding = opened;
    reader = createInterface({ input: process.stdin, output: process.stdout });
    lines = reader[Symbol.asyncIterator]();
    const interrupt = () => reader.close();
    reader.on("SIGINT", interrupt);
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"])
      process.once(sig, interrupt);
    console.log(
      "Join the temporary Workgraph rehearsal on Mac and iPhone (" +
        binding.session +
        "). Keep this launcher open. Only Inspect rehearsal uses the sample host.",
    );
    console.log(
      "In Rex, choose Workgraph · Inspect rehearsal → Sample decision (" +
        id +
        ") → implementer · interrupted → tool-end · check → Answer decision. The compatibility failure is simulated. Cancel at the preview, then repeat and Send once.",
    );
    console.log(
      "For the terminal path, select " +
        id +
        " in the temporary Inbox and press a. The sample PR is unrelated.",
    );
    while (!receipt) {
      const answer = await ask(
        "Press Return here to open the picker or verify an existing answer. Type q to stop.",
      );
      if (answer === "q") {
        console.log("Rehearsal stopped before verification.");
        process.exitCode = 1;
        return;
      }
      receipt = answered(id);
      if (receipt) {
        console.log(
          "Found the saved answer. Skipping the picker and checking recovery.",
        );
        break;
      }
      let result;
      try {
        const output = onRex([
          "--timeout",
          "115s",
          "do",
          "-s",
          binding.session,
          "workgraph_rehearsal",
          "--json",
        ]);
        result = JSON.parse(output);
      } catch {
        if (reader.closed) return;
        console.log(
          "Rex did not return a result. Checking the decision before retrying.",
        );
      }
      receipt = answered(id);
      if (!receipt) {
        console.log(
          "No answer recorded (" +
            (result?.skipped || "no response") +
            "). The same Inbox is still running. Retry from the Rex palette with Workgraph · Inspect rehearsal, or press Return here.",
        );
      }
    }
    closeAllStores();
  } else receipt = work(["submit"], req);
  assert.equal(receipt.state, "applied");
  assert.equal(receipt.results[0].issueId, id);
  await stop();
  await start();
  assert.deepEqual(work(["command", receipt.commandId]), receipt);
  await bot?.restart();
  if (!device) {
    await bot?.workspace();
    await exerciseReviewEdits(platform);
  }
  if (!device) assert.deepEqual(work(["submit"], req), receipt);
  const updated = work(["inbox", "--all"]);
  const resolved = updated.issues.find((x) => x.target.issueId === id);
  assert.equal(resolved.phase, "ready");
  assert(!resolved.attention?.decisionId);
  const answers = query(
    dir,
    "SELECT issue_id FROM comments WHERE text LIKE 'workgraph-lease decision-provided %'",
  );
  assert.equal(answers.length, 1, "Expected exactly one decision answer");
  assert.equal(answers[0].issue_id, id);
  assert(updated.projects[0].autoPaused);
  assert(work(["tools", ref]).events.some((e) => e.toolCallId === "read-1"));
  console.log(
    "Passed exact PR resolution, review, tools, one recorded answer, receipt recovery, history and coordinator pause after restart.",
  );
  if (reader)
    await ask(
      "In Rex, press Esc back to the Inbox on both devices. " +
        id +
        " should be ready. The sample PR can still need attention. Press Return here to close this rehearsal.",
    );
}
try {
  await rehearse();
} finally {
  reader?.close();
  closeInbox();
  closeAllStores();
  await stop();
  tmp.cleanup();
}
