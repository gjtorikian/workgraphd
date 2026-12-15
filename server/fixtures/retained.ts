import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { seed } from "../testStore.ts";
import { centralKey, patchIssue } from "../store.ts";
import { normalizeIssue } from "../normalize.ts";

export function retained(root: string, state: string, legacy = false) {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.email=fixture@example.com",
        "-c",
        "user.name=Fixture",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { cwd: root, encoding: "utf8" },
    ).trim();
  git("init", "-qb", "main");
  git("remote", "add", "origin", "https://github.com/example/demo.git");
  fs.writeFileSync(path.join(root, ".gitignore"), ".env\nbuild/\n");
  fs.writeFileSync(path.join(root, "file.txt"), "base\n");
  git("add", ".gitignore", "file.txt");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const issueId = seed(root, { status: "closed" });
  const runId = "retained/first-run";
  const key = createHash("sha256").update(runId).digest("hex").slice(0, 20);
  const dir = path.join(root, ".git", "workgraph", "runs", key);
  const branch = "workgraph/" + issueId + "-" + key.slice(0, 8);
  const checkout = path.join(
    legacy
      ? dir
      : path.join(state, "pi-workgraph", "runs", centralKey(root), key),
    "checkout",
  );
  fs.mkdirSync(dir, { recursive: true });
  const manifest = path.join(dir, "workspace.json");
  const receipt = path.join(dir, "worktree-removed.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      repoPath: root,
      path: checkout,
      branch,
      baseRevision: base,
    }),
  );
  git("worktree", "add", "-q", "-b", branch, checkout, base);
  fs.writeFileSync(path.join(checkout, "file.txt"), "merged\n");
  git("-C", checkout, "commit", "-qam", "delivered");
  const commit = git("rev-parse", branch);
  const tree = git("rev-parse", branch + "^{tree}");
  const url = "https://github.com/example/demo/pull/12";
  const at = new Date().toISOString();
  const observed = {
    state: "MERGED" as const,
    url,
    checkedAt: at,
    mergedAt: at,
    githubHead: commit,
  };
  const metadata = {
    workgraph_phase: "accepted",
    workgraph_lifecycle_version: 1,
    workgraph_workflow_run_id: "second-run",
    workgraph_workspace_run_id: runId,
    workgraph_workspace_path: checkout,
    workgraph_base_commit: base,
    workgraph_accepted_tree: tree,
    workgraph_result_tree: tree,
    workgraph_delivery: "published",
    workgraphd_delivery_commit: commit,
    workgraphd_delivery_url: url,
  };
  const issue = normalizeIssue(patchIssue(root, issueId, { metadata }));
  const target = { root, issueId, runId, checkout, base, tree, commit, url };
  return { git, manifest, receipt, issue, branch, observed, target };
}
