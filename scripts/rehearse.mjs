// End-to-end operator rehearsal with an isolated registry and no live providers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline/promises";
import { scratch, seed } from "../server/testStore.ts";
import { closeAllStores } from "../server/store.ts";
import { coerceFile } from "../server/registry.ts";
import { Journal } from "../server/v1/journal.ts";

const [client, bundle] = process.argv.slice(2);
if (!client || !path.isAbsolute(client) || (bundle && !path.isAbsolute(bundle)))
  throw Error(
    "Provide an absolute workg binary and optionally an absolute workgraph.lua for device testing",
  );
process.umask(0o077);
const tmp = scratch(),
  dir = tmp.repo("demo"),
  root = tmp.root;
const daemon = fileURLToPath(new URL("../bin/workgraphd", import.meta.url));
const profile = path.join(root, "profile.json");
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
let child, reader;
async function start() {
  child = spawn(process.execPath, [daemon, "serve", "--active"], {
    cwd: dir,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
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
async function rehearse() {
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
  write(
    "gh",
    [
      "#!/bin/sh",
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
  const result = work(["review", "this"]);
  assert.equal(result.state, "applied");
  const ref = "demo/" + result.results[0].issueId;
  for (let i = 0; i < 50 && !work(["show", ref]).review; i++) await delay(100);
  assert(work(["tools", ref]).events.some((e) => e.kind === "tool-end"));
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
  if (bundle) {
    const rex =
      process.env.WORKG_REX_BIN ||
      "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
    const binding = JSON.parse(
      run(
        client,
        ["--profile", profile, "rex", "open", "--json"],
        undefined,
        process.env,
      ),
    );
    write(
      "rehearsal.lua",
      "local install = dofile(" +
        JSON.stringify(bundle) +
        ")\ninstall(" +
        [client, profile, meta.hostId].map((x) => JSON.stringify(x)).join(",") +
        ")\n",
    );
    reader = createInterface({ input: process.stdin, output: process.stdout });
    console.log(
      "Join temporary Rex session " +
        binding.session +
        " on the Mac and iPhone. Use the Inbox only. The regular palette remains bound to your permanent profile.",
    );
    await reader.question(
      "Press Return to open the native picker. Select Sample decision, implementer, check, Answer decision. Use sample text and choose Send. ",
    );
    const output = run(
      rex,
      [
        "--autostart=false",
        ...(process.env.WORKG_REX_SERVER
          ? ["-S", process.env.WORKG_REX_SERVER]
          : []),
        "--timeout",
        "115s",
        "do",
        "-s",
        binding.session,
        path.join(root, "rehearsal.lua"),
        "--action",
        "workgraph_inspect",
        "--json",
      ],
      undefined,
      process.env,
    );
    const extract = (data) =>
      data && typeof data === "object"
        ? data.commandId
          ? data
          : Object.values(data).map(extract).find(Boolean)
        : undefined;
    const reply = JSON.parse(output);
    receipt = extract(reply);
    if (!receipt) {
      console.error(
        "Rehearsal incomplete. Prompt result was " +
          (reply.skipped || "unconfirmed") +
          ". Check client support and rerun.",
      );
      process.exitCode = 1;
      return;
    }
  } else receipt = work(["submit"], req);
  assert.equal(receipt.state, "applied");
  assert.equal(receipt.results[0].issueId, id);
  await stop();
  await start();
  assert.deepEqual(work(["command", receipt.commandId]), receipt);
  if (!bundle) assert.deepEqual(work(["submit"], req), receipt);
  const updated = work(["inbox", "--all"]);
  assert(
    !updated.issues.find((x) => x.target.issueId === id).attention?.decisionId,
  );
  assert(updated.projects[0].autoPaused);
  assert(work(["tools", ref]).events.some((e) => e.toolCallId === "read-1"));
  console.log(
    "Passed exact PR resolution, review, tools, decision, receipt recovery, history and coordinator pause after restart.",
  );
  if (reader)
    await reader.question(
      "Check the refreshed inbox on both devices. Close only the temporary rehearsal session, then press Return. ",
    );
}
try {
  await rehearse();
} finally {
  reader?.close();
  await stop();
  tmp.cleanup();
}
