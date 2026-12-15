/**
 * Remove only a clean linked checkout created by pi-workgraph. Never use
 * --force, prune registrations, delete branches, or traverse arbitrary paths
 * from an issue. Git itself will happily delete ignored files on removal.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { centralKey, resolveRepoRoot } from "./store.ts";

export type RetainedWorktree = {
  root: string;
  issueId: string;
  runId: string;
  checkout: string;
  base: string;
  tree: string;
  commit: string;
  resultCommit?: string;
  url: string;
};

export type CleanupResult = {
  state: "removed" | "kept" | "missing";
  reason: string;
};

const exec = promisify(execFile);
function kept(reason: string): CleanupResult {
  return { state: "kept", reason };
}
const uncertain = () => kept("Could not verify worktree ownership.");
const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const exists = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false });
function read(file: string) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > 16384 || fs.realpathSync(file) !== file)
    throw Error("Invalid workspace record");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
async function git(cwd: string, ...args: string[]) {
  // Inherited GIT_DIR, GIT_INDEX_FILE or GIT_CONFIG_* must never redirect
  // these checks (or the eventual removal) to a different checkout.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  );
  const { stdout } = await exec(
    "git",
    [
      "--no-replace-objects",
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    {
      cwd,
      env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
      timeout: 15_000,
      maxBuffer: 8_000_000,
    },
  );
  return stdout.replace(/\n$/, "");
}

const busyFiles = [
  "locked",
  "index.lock",
  "HEAD.lock",
  "MERGE_HEAD",
  "REBASE_HEAD",
  "rebase-merge",
  "rebase-apply",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_START",
  "sequencer",
  "modules",
];

/** The caller holds the command lock and rechecks the live issue after Git
 * inspection. Keep a receipt outside the checkout so an implementer can
 * reattach the exact branch even if the host stops just after removal. */
export async function retireWorktree(
  target: RetainedWorktree,
  current: () => boolean,
): Promise<CleanupResult> {
  try {
    const { checkout, issueId, runId, base, tree, commit, url } = target;
    const root = fs.realpathSync(target.root);
    const key = createHash("sha256").update(runId).digest("hex").slice(0, 20);
    const label =
      issueId.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60) || "issue";
    const branch = "workgraph/" + label + "-" + key.slice(0, 8);
    const ref = "refs/heads/" + branch;
    if (
      !issueId ||
      !runId ||
      ![base, tree, commit].every((s) => sha.test(s)) ||
      (await git(root, "rev-parse", "--show-toplevel")) !== root
    )
      return uncertain();
    const common = await git(
      root,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    );
    const main = resolveRepoRoot(root);
    if (
      common !== path.join(main, ".git") ||
      fs.realpathSync(common) !== common
    )
      return uncertain();
    const dir = path.join(common, "workgraph", "runs", key);
    const state = process.env.XDG_STATE_HOME?.trim();
    const home =
      state && path.isAbsolute(state)
        ? state
        : path.join(homedir(), ".local", "state");
    const managed = path.join(
      home,
      "pi-workgraph",
      "runs",
      centralKey(main),
      key,
      "checkout",
    );
    if (checkout !== managed && checkout !== path.join(dir, "checkout"))
      return uncertain();
    const sandbox = process.env.WORKGRAPHD_SANDBOX;
    if (
      sandbox &&
      ![common, checkout].every((p) =>
        p.startsWith(fs.realpathSync(sandbox) + path.sep),
      )
    )
      return uncertain();
    const manifest = path.join(dir, "workspace.json");
    const receipt = path.join(dir, "worktree-removed.json");
    const matches = () => {
      const m = read(manifest);
      return (
        m.repoPath === root &&
        m.path === checkout &&
        m.branch === branch &&
        m.baseRevision === base
      );
    };
    if (!matches()) return uncertain();
    const removed: CleanupResult = {
      state: "removed",
      reason: "Removed after merge. Kept branch " + branch + ".",
    };
    if (!exists(checkout)) {
      if (exists(receipt)) {
        const r = read(receipt);
        if (
          r.version === 1 &&
          r.path === checkout &&
          r.branch === branch &&
          r.baseRevision === base &&
          r.url === url &&
          sha.test(r.head) &&
          r.head === (await git(root, "rev-parse", "--verify", ref))
        )
          return removed;
      }
      return {
        state: "missing",
        reason: "Checkout already absent. No cleanup recorded.",
      };
    }
    if (
      exists(receipt) ||
      fs.realpathSync(checkout) !== checkout ||
      !fs.lstatSync(path.join(checkout, ".git")).isFile()
    )
      return uncertain();
    const [top, shared, admin, head, actual] = (
      await git(
        checkout,
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
        "--git-dir",
        "HEAD",
        "HEAD^{tree}",
      )
    ).split("\n");
    if (
      top !== checkout ||
      shared !== common ||
      !admin ||
      !head ||
      path.dirname(admin) !== path.join(common, "worktrees") ||
      fs.realpathSync(admin) !== admin ||
      fs.readFileSync(path.join(admin, "gitdir"), "utf8").trimEnd() !==
        path.join(checkout, ".git")
    )
      return uncertain();
    const busy = () => busyFiles.some((name) => exists(path.join(admin, name)));
    if (busy())
      return kept("Worktree locked or a Git operation is in progress.");
    const status = await git(
      checkout,
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignored=matching",
      "--ignore-submodules=none",
    );
    if (status)
      return kept(
        status.startsWith("!! ")
          ? "Ignored files present."
          : "Local changes or untracked files present.",
      );
    if (
      actual !== tree ||
      (head !== commit && head !== target.resultCommit) ||
      (await git(root, "rev-parse", "--verify", commit + "^{tree}")) !== tree
    )
      return kept("Local commit differs from the reviewed delivery.");
    const entries = (
      await git(checkout, "ls-files", "-v", "--stage", "-z")
    ).split("\0");
    if (
      entries.some(
        (row) => row && (!row.startsWith("H ") || row.startsWith("H 160000 ")),
      )
    )
      return kept("Submodule, unmerged entry or hidden index changes.");
    const records = (await git(root, "worktree", "list", "--porcelain", "-z"))
      .split("\0\0")
      .map((row) => row.split("\0"));
    const linked = records.filter(
      (r) => r[0] === "worktree " + checkout || r.includes("branch " + ref),
    );
    const record = linked[0];
    if (
      linked.length !== 1 ||
      record?.[0] !== "worktree " + checkout ||
      !record.includes("HEAD " + head) ||
      !record.includes("branch " + ref) ||
      record.some((s) => /^(?:locked|prunable|detached|bare)\b/.test(s))
    )
      return uncertain();
    // Recheck the ref and all untracked paths after consulting the store.
    // Deliberately omit --exclude-standard so this also catches a newly
    // written ignored file. Git's own final dirty check omits those.
    if (
      !current() ||
      (await git(checkout, "rev-parse", "--verify", "HEAD")) !== head ||
      (await git(checkout, "ls-files", "--others", "--directory", "-z")) ||
      busy() ||
      !matches() ||
      fs.readFileSync(path.join(admin, "HEAD"), "utf8").trim() !==
        "ref: " + ref ||
      fs.realpathSync(checkout) !== checkout
    )
      return kept("Work changed during cleanup.");
    fs.writeFileSync(
      receipt,
      JSON.stringify({
        version: 1,
        path: checkout,
        baseRevision: base,
        branch,
        head,
        url,
        at: new Date().toISOString(),
      }) + "\n",
      { flag: "wx", mode: 0o600, flush: true },
    );
    try {
      await git(root, "worktree", "remove", "--", checkout);
    } catch {
      if (exists(checkout)) fs.unlinkSync(receipt);
      return kept("Git declined removal. Inspect the checkout.");
    }
    return removed;
  } catch {
    // Failure to inspect a checkout is never evidence that it is safe.
    return uncertain();
  }
}
