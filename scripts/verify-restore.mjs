// Verify a private workgraphd backup against the old reader using disposable copies.
// node --import tsx scripts/verify-restore.mjs BACKUP LEGACY_CHECKOUT /absolute/workg
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { pathToFileURL, fileURLToPath } from "node:url";

const [src, legacy, client] = process.argv.slice(2);
if (!client || !path.isAbsolute(client))
  throw Error("Pass the backup, old checkout and absolute workg path");
const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "workgraph-restore-")),
);
process.umask(0o077);
const read = (file) => JSON.parse(fs.readFileSync(path.join(src, file)));
const write = (file, value) =>
  fs.writeFileSync(path.join(root, file), JSON.stringify(value));
const load = (s) => import(pathToFileURL(path.resolve(legacy, s)).href);
let child, old;
try {
  const env = {
    HOME: root,
    PATH: path.dirname(process.execPath) + ":/usr/bin:/bin",
    WORKGRAPH_STORE: "repo",
    PWUI_PI_HOME: path.join(root, "pi"),
    WORKGRAPHD_CONFIG_DIR: root,
    WORKGRAPHD_STATE_DIR: path.join(root, "state"),
    WORKG_PROFILE: path.join(root, "profile.json"),
  };
  Object.assign(process.env, env);
  old = await load("server/store.ts");
  const { normalizeIssues } = await load("server/normalize.ts");
  const { columnForIssue } = await load("shared/columns.ts");
  const { attentionFor } = await load("shared/attention.ts");
  const { pendingDecision } = await load("shared/decision.ts");
  const { issuePullRequest } = await load("shared/pullRequest.ts");
  const reg = read("registry.json"),
    inventory = read("inventory.json");
  const cache = fs.existsSync(path.join(src, "pull-requests.json"))
    ? read("pull-requests.json")
    : { pullRequests: [] };
  write("pull-requests.json", cache);
  assert.equal(inventory.length, reg.projects.length);
  let stores = 0,
    issues = 0,
    expired = 0,
    live = 0;
  for (const [index, p] of reg.projects.entries()) {
    const inv = inventory.find((i) => i.projectId === p.id);
    assert(inv);
    p.path = path.join(root, "project-" + index);
    fs.mkdirSync(path.join(p.path, ".git"), { recursive: true });
    if (!inv.store) continue;
    const dest = path.join(p.path, ".workgraph", "workgraph.db");
    fs.mkdirSync(path.dirname(dest));
    const file = path.resolve(src, encodeURIComponent(p.id) + ".db");
    assert(fs.lstatSync(file).isFile());
    fs.copyFileSync(file, dest);
    const db = new DatabaseSync(dest, { readOnly: true });
    try {
      assert.equal(
        db.prepare("PRAGMA integrity_check").get().integrity_check,
        "ok",
      );
      assert.equal(
        db.prepare("SELECT count(*) n FROM issues").get().n,
        inv.issues,
      );
    } finally {
      db.close();
    }
    stores++;
    issues += inv.issues;
  }
  write("registry.json", reg);
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  env.WORKGRAPHD_PORT = String(listener.address().port);
  listener.close();
  const cli = fileURLToPath(new URL("../bin/workgraphd", import.meta.url));
  child = spawn(process.execPath, [cli, "serve", "--observer"], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  await Promise.race([
    once(child.stdout, "data", { signal: AbortSignal.timeout(20000) }),
    once(child, "exit").then(() => {
      throw Error("Unexpected exit");
    }),
  ]);
  const snapshot = JSON.parse(
    execFileSync(client, ["inbox", "--all", "--json"], {
      env,
      maxBuffer: 32 << 20,
    }),
  );
  assert.equal(snapshot.projects.length, reg.projects.length);
  assert.equal(snapshot.issues.length, issues);
  assert(!snapshot.projects.some((p) => p.stale));
  const now = Date.parse(snapshot.asOf);
  assert(Number.isFinite(now));
  // Exercise the rollback reader only on these copies, with the observer drained.
  const stopped = once(child, "exit");
  child.kill();
  await stopped;
  for (const p of reg.projects) {
    assert(snapshot.projects.some((x) => x.projectId === p.id));
    const rows = normalizeIssues(old.listIssues(p.path) || [], now);
    for (const row of rows) {
      const pr = issuePullRequest(row);
      if (pr)
        row.pullRequest = cache.pullRequests.find((x) => x.url === pr.url);
      const match = snapshot.issues.find(
        (x) => x.target.projectId === p.id && x.target.issueId === row.id,
      );
      assert(match);
      const column = columnForIssue(row);
      assert.equal(match.status, row.status);
      assert.equal(match.displayState, column === "draft" ? "paused" : column);
      assert.equal(
        match.attention?.kind ?? null,
        attentionFor(row, now) ?? null,
      );
      assert.equal(
        match.attention?.decisionId ?? null,
        attentionFor(row, now) === "decision"
          ? (pendingDecision(row)?.id ?? null)
          : null,
      );
      assert.equal(
        match.pullRequest?.state,
        pr ? (row.pullRequest?.state ?? "UNKNOWN") : undefined,
      );
      if (row.lease) row.lease.live ? live++ : expired++;
    }
  }
  console.log(
    JSON.stringify({
      projects: reg.projects.length,
      stores,
      issues,
      live,
      expired,
      identityAndState: "match",
    }),
  );
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, "exit");
    child.kill();
    await stopped;
  }
  old?.closeAllStores();
  fs.rmSync(root, { recursive: true, force: true });
}
