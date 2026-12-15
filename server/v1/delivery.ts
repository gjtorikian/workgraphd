/**
 * Only a confirmed, versioned operator command may publish. A plan is a
 * local read. The checked Git tree, never the current contents of a working
 * directory, is the input to both the preview and the commit.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import type { Issue } from "../../shared/types.ts";
import {
  issuePullRequest,
  parsePullRequestUrl,
} from "../../shared/pullRequest.ts";
import { HttpError } from "../httpError.ts";
import { latestProofStamp } from "../store.ts";
import { clean, hash, type Target } from "./journal.ts";
import { repository } from "./projects.ts";

const exec = promisify(execFile);
const sha = (v: unknown): v is string =>
  typeof v === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
export function waitingForDelivery(i: Issue) {
  return (
    i.status === "closed" &&
    i.phase === "accepted" &&
    i.metadata.workgraph_delivery === "manual"
  );
}

export function canDeliver(i: Issue) {
  const m = i.metadata;
  return (
    waitingForDelivery(i) &&
    !issuePullRequest(i) &&
    sha(m.workgraph_base_commit) &&
    sha(m.workgraph_accepted_tree) &&
    m.workgraph_accepted_tree === m.workgraph_result_tree &&
    m.workgraph_base_tree !== m.workgraph_accepted_tree &&
    !m.workgraph_finalized_tree
  );
}

export type DeliverySource = {
  cwd: string; // graph and Git objects
  source: string; // checkout containing the operator's origin
  issue: Issue;
  target: Target;
  repo?: string;
  branch?: string;
};
export type Deliver = {
  kind: "deliver";
  target: Target;
  repository: string;
  baseBranch: string;
  baseCommit: string;
  tree: string;
  branch: string;
  title: string;
  confirmed: true;
};

// An exact delivery instruction is a command. Never forward it to a worker
// as a request to act on the operator's GitHub account.
export function deliveryIntent(text = "") {
  return /^(please )?(make|open|create) (a |the )?(pr|pull request)( please)?[.!?]*$/i.test(
    text.trim().replace(/\s+/g, " "),
  );
}

function refused(message: string): never {
  throw new HttpError(409, message);
}
function git(cwd: string, ...args: string[]) {
  try {
    return execFileSync("git", ["--no-replace-objects", ...args], {
      cwd,
      timeout: 5000,
      encoding: "utf8",
      maxBuffer: 2_000_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
  } catch {
    return refused(
      "Cannot read the local Git result. Inspect the checkout before delivery.",
    );
  }
}

// Require the durable proof from the same run, not just a 'closed' card.
// An override, a stale proof after a follow-up or a disabled gate is insufficient.
export function acceptedProof(cwd: string, issue: Issue) {
  const m = issue.metadata;
  const baseCommit = m.workgraph_base_commit,
    tree = m.workgraph_accepted_tree;
  if (
    !waitingForDelivery(issue) ||
    !sha(baseCommit) ||
    !sha(tree) ||
    !sha(m.workgraph_base_tree) ||
    m.workgraph_result_tree !== tree ||
    m.workgraph_finalized_tree
  )
    return;
  try {
    const stamp = latestProofStamp(cwd, issue.id);
    if (!stamp) return;
    const proof = JSON.parse(stamp);
    if (
      proof?.workflowRunId &&
      proof.workflowRunId === m.workgraph_workflow_run_id &&
      proof.verdict?.executionId &&
      proof.check === "passed" &&
      proof.gates?.review === "pass" &&
      proof.gates?.["tree-binding"] === "pass" &&
      proof.gates?.check === "pass" &&
      proof.tree === tree &&
      proof.baseTree === m.workgraph_base_tree
    ) {
      return { baseCommit, tree, baseTree: m.workgraph_base_tree };
    }
  } catch {
    // A missing store or malformed proof never grants publication.
  }
}

export function verifiedTree(cwd: string, issue: Issue) {
  const proof = acceptedProof(cwd, issue);
  if (
    !proof ||
    git(cwd, "rev-parse", "--verify", proof.baseCommit + "^{tree}") !==
      proof.baseTree ||
    git(cwd, "cat-file", "-t", proof.tree) !== "tree"
  )
    return refused(
      "Delivery requires a passing check and independent review of this exact change.",
    );
  return proof;
}

export function resultDiff(s: DeliverySource) {
  const { baseCommit, tree } = verifiedTree(s.cwd, s.issue);
  const diff = git(
    s.cwd,
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    baseCommit,
    tree,
    "--",
  );
  const limit = 1_048_576;
  return (
    clean(diff, limit) +
    (diff.length > limit
      ? "\n[Diff truncated. Inspect the full change in the local workspace.]"
      : "")
  );
}

function destination(s: DeliverySource) {
  const remote = git(
    s.source,
    "remote",
    "get-url",
    "--all",
    "--push",
    "origin",
  );
  const repo =
    /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)(?:\.git)?$/i.exec(
      remote,
    )?.[1];
  if (
    !repo ||
    !s.repo ||
    s.repo !== repo ||
    repository(s.source) !== repo ||
    [".", ".."].includes(repo.split("/")[1]!)
  )
    return refused(
      "The GitHub fetch and push destinations must match the original repository.",
    );
  return { repo, remote };
}

export function previewDelivery(s: DeliverySource) {
  const { baseCommit, tree } = verifiedTree(s.cwd, s.issue);
  if (!canDeliver(s.issue))
    return refused(
      "Only an unpublished change with no existing pull request can create a PR.",
    );
  const { repo } = destination(s);
  const baseBranch =
    s.branch ?? git(s.source, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (!baseBranch || baseBranch.startsWith("-") || baseBranch === "HEAD")
    return refused("Select the base branch in the source checkout first.");
  git(s.source, "check-ref-format", "refs/heads/" + baseBranch);
  const action: Deliver = {
    kind: "deliver",
    target: s.target,
    confirmed: true,
    repository: repo,
    baseCommit,
    baseBranch,
    tree,
    branch:
      "workgraph/" +
      hash(s.target.projectId, s.target.issueId, tree).slice(0, 16),
    title:
      clean(s.issue.title, 120).replace(/\s+/g, " ").trim() ||
      "Workgraph change",
  };
  const stat = clean(
    git(
      s.cwd,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--stat=72,52,25",
      baseCommit,
      tree,
      "--",
    ),
  );
  return { action, stat };
}

export async function publish(
  a: Deliver,
  getSource: () => DeliverySource,
  external: () => void,
) {
  function recheck() {
    const s = getSource();
    if (hash(previewDelivery(s).action) !== hash(a))
      refused("Delivery changed. Preview the result again.");
    return s;
  }
  const s = recheck();
  const { remote } = destination(s);
  const base = "refs/heads/" + a.baseBranch,
    head = "refs/heads/" + a.branch;
  const opts = {
    cwd: s.cwd,
    timeout: 45_000,
    killSignal: "SIGKILL" as const,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
    },
  };
  let refs: string;
  try {
    refs = (
      await exec("git", ["ls-remote", "--refs", remote, base, head], opts)
    ).stdout;
  } catch {
    return refused(
      "Could not verify the destination on GitHub. Nothing was pushed.",
    );
  }
  const lines = refs.trim().split("\n");
  if (!lines.includes(a.baseCommit + "\t" + base))
    return refused(
      "The GitHub base differs from the reviewed commit. Refresh the checkout and review again.",
    );
  if (lines.some((line) => line.endsWith("\t" + head)))
    return refused(
      "The delivery branch already exists. Inspect it before continuing.",
    );
  const commit = git(
    s.cwd,
    "commit-tree",
    a.tree,
    "-p",
    a.baseCommit,
    "-m",
    a.title,
  );
  if (!sha(commit)) return refused("Unable to prepare the reviewed commit.");
  recheck();
  // An empty expected value means create-only. Even a concurrent writer
  // creating the branch after ls-remote cannot have its work replaced.
  external();
  try {
    await exec(
      "git",
      [
        "push",
        "--no-follow-tags",
        "--recurse-submodules=no",
        "--force-with-lease=" + head + ":",
        remote,
        commit + ":" + head,
      ],
      opts,
    );
  } catch {
    throw new HttpError(
      503,
      "Could not confirm the push. Inspect " +
        a.repository +
        " branch " +
        a.branch +
        " before retrying.",
    );
  }
  try {
    const { stdout } = await exec(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "--method",
        "POST",
        "repos/" + a.repository + "/pulls",
        "-f",
        "head=" + a.branch,
        "-f",
        "base=" + a.baseBranch,
        "-f",
        "title=" + a.title,
        "-f",
        "body=This change passed local checks and independent review.",
      ],
      opts,
    );
    const pr = JSON.parse(stdout);
    const ref = parsePullRequestUrl(pr.html_url);
    if (
      !ref ||
      ref.repository.toLowerCase() !== a.repository.toLowerCase() ||
      pr.head?.sha !== commit ||
      pr.base?.ref !== a.baseBranch ||
      pr.head?.ref !== a.branch
    )
      throw Error();
    return { url: ref.url, commit };
  } catch {
    throw new HttpError(
      503,
      "Pushed " +
        a.branch +
        " to " +
        a.repository +
        ". Could not confirm PR creation. Check GitHub before retrying.",
    );
  }
}
