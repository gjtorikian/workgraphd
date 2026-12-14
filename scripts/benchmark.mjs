// Run with node --import tsx scripts/benchmark.mjs /absolute/path/to/workg
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { scratch, seed } from "../server/testStore.ts";
import { patchIssue, closeAllStores } from "../server/store.ts";
import { coerceFile } from "../server/registry.ts";
import WebSocket from "ws";
const workg = process.argv[2];
if (!workg || !path.isAbsolute(workg))
  throw Error("Pass the absolute client path");
const tmp = scratch();
let child, sock;
try {
  const projects = Array.from({ length: 30 }, (_, n) => ({
    id: "p" + n,
    path: tmp.repo("p" + n),
    name: "p" + n,
  }));
  let id;
  for (let n = 0; n < 1000; n++) {
    const item = seed(projects[n % 30].path, {
      title: "Test " + n,
      metadata: { workgraph_phase: "ready", workgraph_lifecycle_version: 1 },
    });
    if (n === 0) id = item;
  }
  const profile = path.join(tmp.root, "profile.json");
  fs.writeFileSync(
    path.join(tmp.root, "registry.json"),
    JSON.stringify(coerceFile({ projects })),
  );
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  listener.close();
  const env = {
    ...process.env,
    WORKG_PROFILE: profile,
    WORKGRAPHD_CONFIG_DIR: tmp.root,
    WORKGRAPHD_STATE_DIR: path.join(tmp.root, "state"),
    WORKGRAPHD_PORT: String(port),
  };
  const cli = fileURLToPath(new URL("../bin/workgraphd", import.meta.url));
  child = spawn(process.execPath, [cli, "serve", "--observer"], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { endpoint, tokenPath } = JSON.parse(fs.readFileSync(profile));
  const headers = {
    authorization: "Bearer " + fs.readFileSync(tokenPath, "utf8").trim(),
  };
  const snapshot = () =>
    JSON.parse(
      execFileSync(workg, ["inbox", "--json"], {
        env,
        maxBuffer: 4 * 1024 * 1024,
      }),
    );
  if (snapshot().issues.length !== 1000) throw Error("Unexpected issue count");
  const inbox = [],
    replay = [];
  for (let n = 0; n < 50; n++) {
    const t = performance.now();
    snapshot();
    inbox.push(performance.now() - t);
  }
  sock = new WebSocket(endpoint.replace("http:", "ws:") + "/changes", {
    headers,
  });
  const frame = () =>
    once(sock, "message", { signal: AbortSignal.timeout(6000) });
  await frame();
  for (let n = 0; n < 50; n++) {
    const event = frame();
    const t = performance.now();
    patchIssue(projects[0].path, id, { fields: { title: "updated-" + n } });
    await event;
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (!snapshot().issues.some((row) => row.title === "updated-" + n))
      throw Error("Missed update");
    replay.push(performance.now() - t);
  }
  const p95 = (times) => Math.round(times.sort((a, b) => a - b)[47]);
  console.log(
    JSON.stringify({
      projects: 30,
      issues: 1000,
      samples: 50,
      inboxP95ms: p95(inbox),
      updateP95ms: p95(replay),
    }),
  );
} finally {
  sock?.terminate();
  if (child && child.exitCode === null) {
    child.kill();
    await once(child, "exit");
  }
  closeAllStores();
  tmp.cleanup();
}
