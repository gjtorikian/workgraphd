// Run the real workg → workgraphd → Pi path for one pull request without
// enabling automation in any registered checkout.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parsePullRequestUrl } from "../shared/pullRequest.ts";
import { headFor, reviewPatch } from "./github.ts";
import { coerceFile } from "./registry.ts";
import { clean } from "./v1/journal.ts";

const daemon = fileURLToPath(new URL("../bin/workgraphd", import.meta.url));
const run = (cmd: string, args: string[], cwd: string, env = process.env) =>
  execFileSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 8_000_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
const binary = (name: string) =>
  run("/usr/bin/which", [name], os.tmpdir()).trim();

async function freePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const addr = listener.address();
  listener.close();
  await once(listener, "close");
  if (!addr || typeof addr === "string") throw Error("No loopback port");
  return String(addr.port);
}

function rexMonitor(label: string, client: string, profile: string) {
  const bundled =
    "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
  const rex =
    process.env.WORKG_REX_BIN ||
    (fs.existsSync(bundled) ? bundled : binary("rex"));
  const server = process.env.WORKG_REX_SERVER;
  if (server && !server.startsWith("unix:///"))
    throw Error("Expected a local Rex server");
  const { REX_SERVER, REX_CLIENT, REX_SESSION, REX_BLOCK, ...env } =
    process.env;
  const call = (...args: string[]) =>
    run(
      rex,
      ["--autostart=false", ...(server ? ["-S", server] : []), ...args],
      os.tmpdir(),
      env,
    );
  if (!JSON.parse(call("whoami", "--json")).endpoint.startsWith("unix:///"))
    throw Error("Expected a local Rex server");
  const created = JSON.parse(
    call(
      "new",
      label,
      "--window",
      "Review",
      "--json",
      "--shell=none",
      "--",
      client,
      "--profile",
      profile,
      "watch",
      "--activity",
    ),
  );
  const session = created.session_id,
    block = created.initial_windows?.[0]?.block_ids?.[0];
  if (!session || !block) throw Error("Could not open Rex monitor");
  console.log(
    "Join " +
      label +
      " in Rex. Type a question for Pi or /merge to open a confirmation for GitHub.",
  );
  return () => {
    try {
      const { blocks } = JSON.parse(
        call("block", "ls", "-s", session, "--json"),
      );
      if (blocks.length === 1 && blocks[0].block_id === block)
        call("session", "kill", session);
      else if (blocks.some((b: { block_id: string }) => b.block_id === block))
        call("block", "close", "-s", session, block);
    } catch {
      console.warn("The temporary Rex monitor may already be closed.");
    }
  };
}

export async function reviewPr(args: string[]) {
  const [inputUrl, option] = args;
  const ref = inputUrl && parsePullRequestUrl(inputUrl);
  if (
    !ref ||
    ref.url !== inputUrl ||
    args.length > 2 ||
    (option && !["--check", "--rex"].includes(option))
  )
    throw Error(
      "Usage: workgraphd review-pr https://github.com/OWNER/REPO/pull/NUMBER [--check | --rex]",
    );
  const pr = JSON.parse(
    run(
      "gh",
      ["pr", "view", inputUrl, "--json", "url,state,baseRefOid,headRefOid"],
      os.tmpdir(),
    ),
  );
  const url: string = pr.url;
  if (
    pr.state !== "OPEN" ||
    url?.toLowerCase() !== inputUrl.toLowerCase() ||
    ![pr.headRefOid, pr.baseRefOid].every((s) => /^[0-9a-f]{40}$/.test(s))
  )
    throw Error(
      "Expected a single open pull request with a base and head commit",
    );
  const patch = await reviewPatch(os.tmpdir(), url, pr.headRefOid);
  console.log(
    pr.url + "  " + pr.headRefOid + "  " + Buffer.byteLength(patch) + " bytes",
  );
  if (option === "--check") return;
  const client = binary("workg");
  binary("pi");
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "workgraph-pr-")),
  );
  const repo = path.join(root, "source"),
    profile = path.join(root, "profile.json");
  let child: ChildProcess | undefined, closeMonitor: (() => void) | undefined;
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const sig of signals) process.once(sig, interrupt);
  try {
    fs.mkdirSync(repo);
    const env = {
      ...process.env,
      WORKGRAPH_STORE: "repo",
      WORKGRAPHD_CONFIG_DIR: root,
      WORKGRAPHD_STATE_DIR: path.join(root, "state"),
      WORKGRAPHD_SANDBOX: root,
      WORKGRAPHD_REVIEW_URL: url,
      WORKGRAPHD_REVIEW_HEAD: pr.headRefOid,
      WORKGRAPHD_REVIEW_MERGE: option === "--rex" ? "1" : "0",
      WORKGRAPHD_METADATA_ONLY: "",
      WORKGRAPHD_PORT: await freePort(),
      GIT_TERMINAL_PROMPT: "0",
    };
    // A caller running from a Git hook can have absolute references to their
    // live index or worktree. No Git command here should ever use them.
    for (const key of Object.keys(env))
      if (key.startsWith("GIT_") && key !== "GIT_TERMINAL_PROMPT")
        Reflect.deleteProperty(env, key);
    const git = (...argv: string[]) =>
      run(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.symlinks=false",
          ...argv,
        ],
        repo,
        env,
      );
    git("init", "-q");
    git(
      "remote",
      "add",
      "origin",
      "https://github.com/" + ref.repository + ".git",
    );
    // The contributor's branch stays a patch. Only materialize tracked base
    // files and never import project Pi settings or a work database.
    git(
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "fetch",
      "--quiet",
      "--depth=1",
      "--no-tags",
      "origin",
      pr.baseRefOid,
    );
    git(
      "checkout",
      pr.baseRefOid,
      "--",
      ".",
      ":(exclude).pi",
      ":(exclude).workgraph",
    );
    fs.writeFileSync(
      path.join(root, "registry.json"),
      JSON.stringify(
        coerceFile({
          projects: [{ id: "review", name: ref.repository, path: repo }],
          steps: { prReview: { auto: false, extra: "", skills: [] } },
        }),
      ),
    );
    // The isolated host does not run the background PR poller. Seed its
    // snapshot from the checked revision so Rex can show the observed state.
    fs.writeFileSync(
      path.join(root, "pull-requests.json"),
      JSON.stringify({
        pullRequests: [
          { url, state: pr.state, checkedAt: new Date().toISOString() },
        ],
      }),
    );
    run(process.execPath, [daemon, "project", "pause", "review"], repo, env);
    const host = spawn(process.execPath, [daemon, "serve", "--active"], {
      cwd: repo,
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    child = host;
    await Promise.race([
      once(host.stdout!, "data", { signal: AbortSignal.timeout(15000) }),
      once(host, "exit").then(() => {
        throw Error("Review host stopped");
      }),
    ]);
    const work = (...cmd: string[]) => {
      try {
        return JSON.parse(
          run(client, ["--profile", profile, "--json", ...cmd], repo, env),
        );
      } catch (error) {
        // workg emits the reason in its JSON response even on nonzero exit.
        const stdout = (error as { stdout?: string }).stdout;
        if (!stdout) throw error;
        const failure = JSON.parse(stdout);
        throw Error(
          clean(
            failure.message || failure.summary || "Workgraph command failed",
          ),
        );
      }
    };
    const meta = work("doctor");
    if (
      !meta.capabilities?.includes("review-session") ||
      meta.commands?.join(",") !==
        (option === "--rex"
          ? "review,review-again,merge"
          : "review,review-again")
    )
      throw Error("Expected a host restricted to the selected PR");
    if (option === "--rex")
      closeMonitor = rexMonitor(
        "Review " +
          ref.repository +
          " " +
          ref.label +
          " " +
          path.basename(root).slice(-6),
        client,
        profile,
      );
    abort.signal.throwIfAborted();
    console.log("Starting a local Pi review. Findings stay off GitHub.");
    const deadline = Date.now() + 20 * 60 * 1000;
    let receipt = work("review", url);
    while (receipt.state === "pending") {
      if (Date.now() > deadline)
        throw Error("Timed out waiting for the review receipt");
      await delay(750, undefined, { signal: abort.signal });
      receipt = work("command", receipt.commandId);
    }
    const id = receipt.results?.[0]?.issueId;
    if (receipt.state !== "applied" || !id)
      throw Error("Review was not queued");
    const target = "review/" + id;
    console.log("Queued " + target + " · " + receipt.commandId);
    for (;;) {
      await delay(1000, undefined, { signal: abort.signal });
      const detail = work("show", target);
      if (detail.issue.attention?.kind === "review-failed")
        throw Error(detail.review || "Review failed");
      if (detail.review) {
        if (
          detail.issue.pullRequest?.headSha !== pr.headRefOid ||
          (await headFor(repo, url)) !== pr.headRefOid
        )
          throw Error("PR changed during review. Run again for the new head.");
        console.log("\n" + clean(detail.review, 64000));
        break;
      }
      if (Date.now() > deadline)
        throw Error("Timed out waiting for review findings");
    }
    if (closeMonitor && process.stdin.isTTY) {
      const input = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        await input.question("\nPress Return here when finished in Rex. ", {
          signal: abort.signal,
        });
      } finally {
        input.close();
      }
    }
  } finally {
    closeMonitor?.();
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
    fs.rmSync(root, { recursive: true, force: true });
    for (const sig of signals) process.off(sig, interrupt);
  }
}
