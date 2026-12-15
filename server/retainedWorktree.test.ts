import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { retained } from "./fixtures/retained.ts";
import { scratch, type Scratch } from "./testStore.ts";
import { retireWorktree } from "./retainedWorktree.ts";
import { mergedWorktree } from "./v1/worktrees.ts";
import { showIssue } from "./store.ts";

let tmp: Scratch;
beforeEach(() => {
  tmp = scratch();
  vi.stubEnv("XDG_STATE_HOME", tmp.root);
  vi.stubEnv("WORKGRAPHD_SANDBOX", tmp.root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  tmp.cleanup();
});

it.each([true, false])(
  "removes only a delivered linked checkout, preserving branch, history and source (legacy %s)",
  async (legacy) => {
    const { target, branch, manifest, receipt, git } = retained(
      tmp.repo(),
      tmp.root,
      legacy,
    );
    const { root, checkout, commit } = target;
    const before = showIssue(root, target.issueId);
    fs.writeFileSync(path.join(root, "file.txt"), "source edits\n");
    fs.writeFileSync(path.join(root, ".env"), "private\n");
    const other = path.join(tmp.root, "unrelated");
    git("worktree", "add", "-qb", "other", other, "main");
    const result = await retireWorktree(target, () => true);
    expect(result.state, result.reason).toBe("removed");
    expect(fs.existsSync(checkout)).toBe(false);
    expect(git("worktree", "list", "--porcelain")).not.toContain(checkout);
    expect(git("rev-parse", branch)).toBe(commit);
    expect(git("branch", "--show-current")).toBe("main");
    expect(fs.existsSync(path.join(other, "file.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe(
      "source edits\n",
    );
    expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toBe("private\n");
    expect(fs.existsSync(manifest)).toBe(true);
    expect(JSON.parse(fs.readFileSync(receipt, "utf8"))).toMatchObject({
      version: 1,
      branch,
      path: checkout,
      head: commit,
      baseRevision: target.base,
    });
    expect(showIssue(root, target.issueId)).toEqual(before);
    expect(await retireWorktree(target, () => true)).toEqual(result);
  },
);

it.each([
  "modified",
  "staged",
  "untracked",
  "ignored",
  "assume",
  "skip",
  "locked",
  "detached",
  "changed branch",
  "new commit",
  "in progress",
  "stale",
  "unknown",
  "bad receipt",
  "symlink",
])("protects %s worktrees", async (mode) => {
  const { git, target, manifest, receipt } = retained(tmp.repo(), tmp.root);
  const { checkout, root } = target;
  const local = (...args: string[]) => git("-C", checkout, ...args);
  const write = (p: string) =>
    fs.writeFileSync(path.join(checkout, p), "keep me");
  switch (mode) {
    case "modified":
      write("file.txt");
      break;
    case "staged":
      write("file.txt");
      local("add", "file.txt");
      break;
    case "untracked":
      write("new file\nname");
      break;
    case "ignored":
      write(".env");
      break;
    case "assume":
      local("update-index", "--assume-unchanged", "file.txt");
      write("file.txt");
      break;
    case "skip":
      local("update-index", "--skip-worktree", "file.txt");
      write("file.txt");
      break;
    case "locked":
      git("worktree", "lock", checkout);
      break;
    case "detached":
      local("checkout", "-q", "--detach");
      break;
    case "changed branch":
      local("switch", "-qc", "user-branch");
      break;
    case "new commit":
      local("commit", "--allow-empty", "-qm", "keep my commit");
      break;
    case "in progress":
      fs.writeFileSync(
        path.join(local("rev-parse", "--git-dir"), "MERGE_HEAD"),
        target.base,
      );
      break;
    case "unknown":
      fs.writeFileSync(
        manifest,
        JSON.stringify({ repoPath: root, path: root }),
      );
      break;
    case "bad receipt":
      fs.writeFileSync(receipt, "mine");
      break;
    case "symlink":
      fs.renameSync(checkout, checkout + "-elsewhere");
      fs.symlinkSync(checkout + "-elsewhere", checkout, "dir");
      break;
  }
  const result = await retireWorktree(target, () => mode !== "stale");
  expect(result.state).toBe("kept");
  expect(fs.existsSync(path.join(checkout, "file.txt"))).toBe(true);
  expect(fs.existsSync(receipt)).toBe(mode === "bad receipt");
  if (mode === "ignored")
    expect(fs.readFileSync(path.join(checkout, ".env"), "utf8")).toBe(
      "keep me",
    );
});

it("keeps an ignored file created during the final eligibility check", async () => {
  const { target, receipt } = retained(tmp.repo(), tmp.root);
  const ignored = path.join(target.checkout, ".env");
  const result = await retireWorktree(target, () => {
    fs.writeFileSync(ignored, "private");
    return true;
  });
  expect(result.state).toBe("kept");
  expect(fs.readFileSync(ignored, "utf8")).toBe("private");
  expect(fs.existsSync(receipt)).toBe(false);
});

it("never uses a manifest or issue path to remove the main checkout or an arbitrary linked checkout", async () => {
  const { git, target, manifest } = retained(tmp.repo(), tmp.root);
  const other = path.join(tmp.root, "other");
  git("worktree", "add", "-qb", "other", other, "main");
  const m = JSON.parse(fs.readFileSync(manifest, "utf8"));
  for (const checkout of [target.root, other]) {
    fs.writeFileSync(manifest, JSON.stringify({ ...m, path: checkout }));
    expect(
      (await retireWorktree({ ...target, checkout }, () => true)).state,
    ).toBe("kept");
    expect(fs.existsSync(path.join(checkout, "file.txt"))).toBe(true);
  }
});
it("requires a matching delivery, terminal proof and this PR's merge, including private work and old finalizers", () => {
  const { issue, observed, target, git, branch } = retained(
    tmp.repo(),
    tmp.root,
  );
  const { root, commit, url } = target;
  const source = { issue, root, source: root };
  expect(mergedWorktree(source, observed)).toMatchObject(target);
  expect(mergedWorktree(source)).toBeUndefined();
  for (const delta of [
    { state: "CLOSED" as const },
    { state: "OPEN" as const },
    { mergedAt: null },
    { url: url + "3" },
    { githubHead: target.base },
  ])
    expect(mergedWorktree(source, { ...observed, ...delta })).toBeUndefined();
  for (const delta of [
    { status: "in_progress" as const },
    { phase: "planning" as const },
    {
      lease: {
        holder: "agent",
        epoch: 2,
        live: true,
        expiresAt: new Date(Date.now() + 10000).toISOString(),
      },
    },
  ])
    expect(
      mergedWorktree({ ...source, issue: { ...issue, ...delta } }, observed),
    ).toBeUndefined();
  const patch = (values: Record<string, unknown>) => ({
    ...source,
    issue: { ...issue, metadata: { ...issue.metadata, ...values } },
  });
  for (const delta of [
    { workgraph_delivery: "manual" },
    { workgraphd_delivery_url: "" },
    { workgraph_halt_unconfirmed: true },
    { workgraph_result_tree: "" },
    {
      workgraph_decision_pending: true,
      workgraph_decision_id: "d",
      workgraph_decision_question: "OK?",
    },
    { workgraph_outcome_status: "pending" },
  ])
    expect(
      mergedWorktree(patch(delta), observed),
      JSON.stringify(delta),
    ).toBeUndefined();
  const unpublished = patch({
    workgraph_delivery: "manual",
    workgraphd_delivery_url: "",
    workgraphd_delivery_commit: "",
  });
  expect(
    mergedWorktree({ ...unpublished, published: { url, commit } }, observed),
  ).toMatchObject(target);
  const old = patch({
    workgraph_delivery: "",
    workgraphd_delivery_url: "",
    workgraphd_delivery_commit: "",
    workgraph_finalization_status: "success",
    workgraph_finalization_result: JSON.stringify({
      data: { prUrl: url, commit, branch },
    }),
  });
  expect(mergedWorktree(old, observed)).toMatchObject(target);
  git("remote", "set-url", "origin", "https://github.com/example/other.git");
  expect(mergedWorktree(source, observed)).toBeUndefined();
});
