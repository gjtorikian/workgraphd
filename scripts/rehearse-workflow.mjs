// Real Pi coordinator, test executors, no provider credentials or network Git.
// Run from a development checkout. The core checkout supplies its test harness.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { coerceFile } from "../server/registry.ts";
import { scratch } from "../server/testStore.ts";

const [cli, source] = process.argv.slice(2);
if (!cli || !source || !path.isAbsolute(cli) || !path.isAbsolute(source))
  throw Error(
    "Pass absolute paths to workg and the pi-workgraph source checkout.",
  );
const core = fs.realpathSync(source);
const pi = execFileSync("sh", ["-c", "command -v pi"], {
  encoding: "utf8",
}).trim();
const daemon = fileURLToPath(new URL("../bin/workgraphd", import.meta.url));
process.umask(0o077);
const tmp = scratch(),
  { root, piHome } = tmp;
const registered = tmp.repo("demo"),
  oneOff = tmp.repo("one-off");
const listener = createServer().listen(0, "127.0.0.1");
await once(listener, "listening");
const port = String(listener.address().port);
listener.close();
const env = {
  HOME: root,
  PATH: [
    root,
    path.dirname(pi),
    path.dirname(process.execPath),
    "/usr/bin",
    "/bin",
  ].join(":"),
  GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  PI_OFFLINE: "1",
  PI_SKIP_VERSION_CHECK: "1",
  PI_CODING_AGENT_DIR: piHome,
  PWUI_PI_HOME: piHome,
  WORKGRAPHD_CONFIG_DIR: root,
  WORKGRAPHD_STATE_DIR: path.join(root, "state"),
  WORKGRAPHD_PORT: port,
  WORKGRAPHD_SANDBOX: root,
  XDG_STATE_HOME: path.join(root, "local"),
  WORKGRAPH_STORE: "repo",
  WORKGRAPH_FINALIZATION: '{"instructions":"unexpected publication"}',
  WORKGRAPH_OUTCOME: '{"instructions":"unexpected notification"}',
};
const write = (file, text) =>
  fs.writeFileSync(path.join(root, file), text, { mode: 0o700 });
const run = (cmd, ...args) =>
  execFileSync(cmd, args, { env, cwd: root, encoding: "utf8", timeout: 45000 });
const work = (...args) =>
  JSON.parse(
    run(cli, "--profile", path.join(root, "profile.json"), "--json", ...args),
  );
async function until(fn) {
  for (let i = 0; i < 180; i++) {
    const result = fn();
    if (result) return result;
    await wait(250);
  }
  throw Error("Timed out waiting for the coordinator");
}
let host;
try {
  for (const repo of [registered, oneOff]) {
    const git = (...args) => run("git", "-C", repo, ...args);
    git("init", "-qb", "main");
    git("config", "user.name", "Example");
    git("config", "user.email", "example@example.com");
    git(
      "remote",
      "add",
      "origin",
      "https://github.com/example/" + path.basename(repo) + ".git",
    );
    fs.writeFileSync(path.join(repo, "notes.txt"), "original\n");
    if (repo === registered)
      fs.writeFileSync(
        path.join(repo, "Makefile"),
        "test:\n\tgrep -qx reviewed notes.txt\n",
      );
    git("add", ".");
    git("commit", "-qm", "Initial");
    fs.writeFileSync(path.join(repo, "notes.txt"), "local draft\n");
  }
  write(
    "registry.json",
    JSON.stringify(
      coerceFile({
        projects: [{ id: "demo", name: "demo", path: registered }],
        workgraphDefaults: {
          compatInSession: false,
          dispatch: true,
          pollMs: 5000,
          finalization: { instructions: "unexpected publication" },
          subagentsExecutor: { enabled: true },
        },
      }),
    ),
  );
  write(
    "pi-home/settings.json",
    JSON.stringify({ packages: [core], quietStartup: true }),
  );
  fs.mkdirSync(path.join(piHome, "extensions"));
  write("gh", '#!/bin/sh\ntouch "$HOME/unexpected-github"\nexit 1\n');
  // Triage only. All actual coordinators run through the installed Pi binary.
  write(
    "pi",
    `#!/usr/bin/env node
const fs=require("fs"), env=process.env;
if(env.PWUI_TRIAGE_JOB){
  const {items}=JSON.parse(fs.readFileSync(env.PWUI_TRIAGE_JOB));
  const low=Object.fromEntries(items.filter(i=>JSON.stringify(i.state).includes("Shortcut")).map(i=>[i.key,0.98]));
  fs.writeFileSync(env.PWUI_TRIAGE_RESULT,JSON.stringify({low}));
} else {
  process.execve(${JSON.stringify(pi)},[${JSON.stringify(pi)},...process.argv.slice(2)],env);
}
`,
  );
  write(
    "pi-home/extensions/fixture.ts",
    `
import {installFakeExecutor} from ${JSON.stringify(path.join(core, "test/helpers/fake-executor.ts"))};
import {workflowWorkspace} from ${JSON.stringify(path.join(core, "src/adapters/workspace.ts"))};
import {publicChildUsage} from ${JSON.stringify(path.join(core, "src/adapters/observation.ts"))};
import fs from "node:fs";
export default function fixture(pi){
 const workspace={path:"",baseRevision:""};
 const attempts=new Map();
 pi.events.on("workgraph:v1:run:accepted",a=>attempts.set(a.inReplyTo,a.executionId));
 installFakeExecutor(pi.events,{
   executorId:"fixture",priority:100,roles:["implementer","planner","reviewer","finalizer","revision"],
   onRequest(r){
     fs.appendFileSync(process.env.HOME+"/roles",r.role+"\\n");
     // Deliver a metered child completion twice over the real Pi event path.
     const usage=publicChildUsage({model:r.role,usage:{input:10,output:2,cost:0.125}});
     const observed={workflowRunId:r.workflowRunId,issueId:r.issue.id,executionId:attempts.get(r.messageId),role:r.role,usage};
     pi.events.emit("workgraph:observer:child",observed);
     pi.events.emit("workgraph:observer:child",observed);
     if(r.role!=="implementer")return;
     const made=workflowWorkspace(process.cwd(),r.workspace.sourceWorkflowRunId??r.workflowRunId,r.issue.id,true);
     Object.assign(workspace,made);
     fs.writeFileSync(made.path+"/notes.txt","reviewed\\n");
   },
   roleScripts:{
     planner:{provenance:{harness:"fake",model:"plan",provider:"A"},plan:{steps:[{description:"Edit notes",targets:["notes.txt"]}]}},
     implementer:{workspace,provenance:{harness:"fake",model:"worker",provider:"A"}},
     reviewer:{verdict:{findings:[]},provenance:{harness:"fake",model:"reviewer",provider:"B"}},
     finalizer:{outcome:"failure",executionError:"unexpected publication"}
   }
 });
}
`,
  );
  host = spawn(process.execPath, [daemon, "serve", "--active"], {
    env,
    cwd: root,
    stdio: ["ignore", "pipe", "inherit"],
  });
  await once(host.stdout, "data");
  assert(work("doctor").commands.includes("deliver"));
  for (const repo of [registered, oneOff]) {
    const shortcut = repo === oneOff;
    write("roles", "");
    const receipt = work(
      "run",
      "--cwd",
      repo,
      shortcut ? "Shortcut edit" : "Planned edit",
    );
    const [{ projectId, issueId }] = receipt.results,
      ref = projectId + "/" + issueId;
    assert.equal(projectId, shortcut ? "tasks" : "demo");
    if (shortcut) {
      const question = await until(() => {
        const { issue } = work("show", ref);
        return issue.attention?.kind === "decision" && issue;
      });
      assert.match(question.attention.summary, /\/check/);
      work(
        "answer",
        ref,
        "--version",
        question.target.version,
        "--decision",
        question.attention.decisionId,
        "/check grep -qx reviewed notes.txt",
      );
    }
    const verified = await until(() => {
      const item = work("show", ref);
      if (item.issue.displayState === "escalated")
        throw Error(item.issue.attention?.summary);
      return item.issue.attention?.kind === "verified" && item;
    });
    assert.equal(!!verified.plan, !shortcut);
    const brief = work("brief", "--peek");
    const agents = shortcut ? 2 : 3;
    assert.equal(brief.cost.usd, agents * 0.125, JSON.stringify(brief.cost));
    assert.equal(brief.cost.priced, agents);
    assert.equal(brief.cost.tokens, agents * 12);
    assert(
      brief.needs.some(
        (c) => c.projectId + "/" + c.issueId === ref && c.kind === "verified",
      ),
    );
    assert.equal(
      work("rex", "report", "brief").cursor.through,
      brief.cursor.through,
    );
    assert.deepEqual(
      fs.readFileSync(path.join(root, "roles"), "utf8").trim().split("\n"),
      shortcut
        ? ["implementer", "reviewer"]
        : ["planner", "implementer", "reviewer"],
    );
    assert.equal(
      fs.readFileSync(path.join(repo, "notes.txt"), "utf8"),
      "local draft\n",
    );
    fs.writeFileSync(
      path.join(verified.workspace, "notes.txt"),
      "after review\n",
    );
    const diff = work("diff", ref).diff;
    assert.match(diff, /\+reviewed/);
    assert.doesNotMatch(diff, /local draft|after review/);
    const preview = work("deliver", "--preview", ref);
    assert.equal(preview.action.repository, "example/" + path.basename(repo));
    assert.equal(preview.action.baseBranch, "main");
    work("close", ref);
    assert.equal(work("inbox").issues.length, 0);
    const closed = work("brief", "--mark-read");
    assert(
      closed.updates.some(
        (c) =>
          c.projectId + "/" + c.issueId === ref &&
          c.changes.some((e) => e.kind === "completed"),
      ),
    );
    assert.deepEqual(work("brief").updates, []);
    assert.equal(work("brief").cost.usd, null);
  }
  const stats = work("stats");
  assert.equal(stats.totals.reviewed, 2, JSON.stringify(stats));
  assert.equal(stats.totals.firstPass, 2);
  assert.equal(stats.shortcuts.evaluated, 1);
  assert.equal(stats.totals.planned, 1);
  assert.equal(stats.cost.usd, 0.625);
  assert.equal(stats.cost.priced, 5);
  assert.equal(stats.cost.tokens, 60);
  assert.equal(stats.pairs[0].reviewed, 2);
  assert.equal(stats.pairs[0].implementer, "worker");
  assert.equal(stats.pairs[0].reviewer, "reviewer");
  assert.deepEqual(work("prs").issues, []);
  assert(!fs.existsSync(path.join(oneOff, ".workgraph")));
  assert(!fs.existsSync(path.join(root, "unexpected-github")));
  console.log(
    "Passed full planning, shortcut, explicit check, independent review, private diff, PR preview, brief, metered usage, quality metrics and local archive.",
  );
} finally {
  if (host && host.exitCode === null && host.signalCode === null) {
    const stopped = once(host, "exit");
    host.kill();
    await stopped;
  }
  tmp.cleanup();
}
