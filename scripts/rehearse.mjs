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
import { scratch, seed, stored } from "../server/testStore.ts";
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
    write(
      "rehearsal.lua",
      "local install = dofile(" +
        JSON.stringify(bundle) +
        ")\ninstall(" +
        [client, profile, meta.hostId].map((x) => JSON.stringify(x)).join(",") +
        ")\n",
    );
    reader = createInterface({ input: process.stdin, output: process.stdout });
    lines = reader[Symbol.asyncIterator]();
    const interrupt = () => reader.close();
    reader.on("SIGINT", interrupt);
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"])
      process.once(sig, interrupt);
    console.log(
      "Join the temporary Workgraph rehearsal on Mac and iPhone (" +
        binding.session +
        "). Keep this terminal open. Your usual palette stays on your permanent host.",
    );
    console.log(
      "Inspect Sample decision → implementer → check → Answer decision. Try cancel first, then Send. Alternatively press a on " +
        id +
        " in the temporary Inbox.",
    );
    while (!receipt) {
      const answer = await ask(
        "Return opens the picker or verifies a terminal answer. Type q to end this rehearsal.",
      );
      if (answer === "q") {
        console.log("Rehearsal stopped before verification.");
        process.exitCode = 1;
        return;
      }
      receipt = answered(id);
      if (receipt) {
        console.log(
          "Found a recorded answer. Native prompt completion still requires a device check.",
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
          path.join(root, "rehearsal.lua"),
          "--action",
          "workgraph_inspect",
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
            "). The same Inbox is still running. Reconnect and retry or answer in the Inbox.",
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
    await ask(
      "Check the refreshed Inbox on both devices. Press Return to close the temporary Inbox and stop its server.",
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
