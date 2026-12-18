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
export const sha = (v: unknown): v is string =>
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
  /** The subject of the commit for a push to an existing PR. */
  title?: string;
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

function commandText(text: string) {
  const command = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^(?:ok(?:ay)?|yes|sure),? /, "")
    .replace(/^please /, "")
    .replace(/^go ahead and /, "");
  // A bare verb in "push and pop" or "merge and sort" is ambiguous.
  // Require a complete instruction or an explicit object in this case.
  return /^(?:push|merge)(?: (?:and|then|&) |[,;] )/.test(command)
    ? ""
    : command;
}

// A leading delivery instruction can include a second request ("open the
// PR, babysit"). Block the whole message before it interrupts ongoing work.
// Only an explicit preview and confirmation can publish. Keep "open a PR
// template" and "push notifications" available as ordinary coding requests.
const endOfAction = String.raw`(?:,? please)?(?:[.!?]*$|[.!?,;] | (?:and|then|&) )`;
const openCommand = new RegExp(
  `^(?:make|open|create) (?:a |the )?(?:pr|pull request)${endOfAction}`,
);
export function deliveryIntent(text = "") {
  return openCommand.test(commandText(text));
}

const changePhrase =
  "(?: (?:it|(?:the|this|that|these|those) (?:changes?|fix|commit)|this|that))?";
const commitFirst = String.raw`(?:(?:make (?:a |the )?)?commit${changePhrase}(?: and|,? then|,| &| \+)? )?`;
const pushTarget = String.raw`(?: to (?:(?:the|this|that) )?(?:(?:existing|current) )?(?:branch|pr|pull request|origin|github)(?: #\d+)?)?`;
const pushCommand = new RegExp(
  `^${commitFirst}push${changePhrase}${pushTarget}${endOfAction}`,
);

// A complete positive instruction on a bound operator action can authorize
// one PR branch update. A mention in prose or a request to work on "push
// notifications" grants nothing. Never partially honor a compound command.
const explicitPush = new RegExp(
  "^" +
    commitFirst +
    "push" +
    changePhrase +
    "(?: to (?:(?:the|this|that) )?(?:(?:existing|current) )?(?:branch|pr|pull request|origin|github))?" +
    "(?:,? (?:and|then) (?:watch|monitor|check) (?:the )?(?:ci|checks))?" +
    "(?:,? please)?[.!]*$",
);
export function pushRequest(text = ""): "push" | "fix" | undefined {
  const command = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^(?:ok(?:ay)?|yes|sure),? /, "")
    .replace(/^please /, "")
    .replace(/^go ahead and /, "");
  if (explicitPush.test(command)) return "push";
  const fix =
    /^fix(?: (?:it|this|ci|the (?:tests?|checks?|build|failures?|issues?)))?(?:,? (?:and|then) |, )(.+)$/.exec(
      command,
    );
  if (fix && explicitPush.test(fix[1]!)) return "fix";
}

// Also catch incomplete delivery requests, so they cannot accidentally
// interrupt a running implementation or start a new task.
export function pushIntent(text = "") {
  return pushCommand.test(commandText(text));
}

// PR reviews have a separate, confirmed merge command. Never send a merge
// shortcut from an implementation card back through coding and review.
const mergeCommand = new RegExp(
  `^(?:/merge|(?:approve (?:and|&) )?(?:squash )?merge(?: (?:it|this|(?:the|this) (?:pr|pull request)))?)${endOfAction}`,
);
export function mergeIntent(text = "") {
  return mergeCommand.test(commandText(text));
}

function refused(message: string): never {
  throw new HttpError(409, message);
}
export function git(cwd: string, ...args: string[]) {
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

export function destination(s: Pick<DeliverySource, "source" | "repo">) {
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

export function signsCommits(source: string) {
  try {
    return (
      git(
        source,
        "config",
        "--type=bool",
        "--default=false",
        "--get",
        "commit.gpgSign",
      ) === "true"
    );
  } catch {
    return refused(
      "Cannot read Git commit.gpgSign. Check the repository's signing configuration. Nothing was pushed.",
    );
  }
}

export async function prepareCommit(
  s: DeliverySource,
  a: Pick<Deliver, "tree" | "baseCommit" | "title">,
  baseEnv: NodeJS.ProcessEnv,
) {
  // commit-tree ignores commit.gpgSign without an explicit -S. Read the
  // operator's effective repo config, including conditional includes. A
  // one-off task has a private clone which must retain its own objects.
  const sign = signsCommits(s.source);
  const env = { ...baseEnv };
  if (s.source !== s.cwd) {
    env.GIT_OBJECT_DIRECTORY = git(
      s.cwd,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "objects",
    );
  }
  const args = ["--no-replace-objects", "commit-tree"];
  if (sign) args.push("-S");
  args.push(a.tree, "-p", a.baseCommit, "-m", a.title);
  let commit: string;
  try {
    // Keep serving the Inbox while waiting for the operator's signer.
    const { stdout } = await exec("git", args, {
      cwd: s.source,
      env,
      timeout: 25_000,
      killSignal: "SIGKILL",
    });
    commit = stdout.trim();
  } catch {
    return refused(
      sign
        ? "Git could not create a signed commit. Check your signing key, unlock or approve the signer and retry. Nothing was pushed."
        : "Unable to prepare the reviewed commit. Nothing was pushed.",
    );
  }
  if (!sha(commit)) return refused("Unable to prepare the reviewed commit.");
  if (
    sign &&
    !/^gpgsig(?:-sha256)? /m.test(
      git(s.cwd, "cat-file", "commit", commit).split("\n\n", 1)[0]!,
    )
  )
    return refused("Git returned an unsigned commit. Nothing was pushed.");
  return commit;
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
  const commit = await prepareCommit(s, a, opts.env);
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
