import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Issue } from "../../shared/types.ts";
import {
  issuePullRequest,
  parsePullRequestUrl,
} from "../../shared/pullRequest.ts";
import { openPulls } from "../github.ts";
import { HttpError } from "../httpError.ts";
import { atomic, patchIssue } from "../store.ts";
import { uiActor } from "../workgraph.ts";
import {
  destination,
  git,
  prepareCommit,
  sha,
  signsCommits,
  verifiedTree,
  type DeliverySource,
} from "./delivery.ts";
import { clean, hash, type Receipt } from "./journal.ts";
import type { View } from "./view.ts";

const exec = promisify(execFile);
function stop(message: string): never {
  throw new HttpError(409, message);
}

export type PushTarget = {
  projectId: string;
  issueId: string;
  url: string;
  headSha: string;
  branch: string;
  base: string;
  binding?: string;
  commit?: string;
};

// Only Commands can mint an authorization from a direct operator instruction.
// No GitHub, Slack, issue-description or worker text is read as a command.
export async function pushTarget(
  v: View,
  p: string,
  i: Issue,
): Promise<PushTarget> {
  const link = issuePullRequest(i);
  if (!link)
    stop(
      "No existing branch is linked to this card. Use workg deliver REF for a new PR. Nothing pushed.",
    );
  const cwd = v.entry(p).path;
  return resolvePushTarget(
    p,
    i.id,
    cwd,
    v.repos.get(p),
    link.url,
    i.pullRequest?.githubHead ||
      i.metadata.workgraphd_delivery_commit ||
      i.metadata.workgraphd_review_head,
  );
}

export async function resolvePushTarget(
  p: string,
  id: string,
  cwd: string,
  repository: string | undefined,
  url: string,
  seen: unknown,
): Promise<PushTarget> {
  const link = parsePullRequestUrl(url);
  if (!link) stop("No valid PR to update. Nothing pushed.");
  const { repo } = destination({ source: cwd, repo: repository });
  if (link.repository.toLowerCase() !== repo.toLowerCase())
    stop("Linked PR belongs to a different repository. Nothing pushed.");
  const [pr] = await openPulls(cwd, repo, link.url, undefined, true).catch(
    () => [],
  );
  if (
    !pr ||
    pr.headRepository.toLowerCase() !== repo.toLowerCase() ||
    !pr.description?.base
  )
    stop(
      "Push requires an open PR in this repository. Forks need a separate Git push.",
    );
  const branch = pr.headBranch;
  if (
    !branch ||
    branch.startsWith("-") ||
    branch === pr.description.base ||
    /^(?:main|master|HEAD)$/.test(branch)
  )
    stop("Cannot update a base branch. Nothing pushed.");
  git(cwd, "check-ref-format", "refs/heads/" + branch);
  if (seen && seen !== pr.headSha)
    stop(
      "PR head changed. Refresh the PR and inspect the new changes. Nothing pushed.",
    );
  return {
    projectId: p,
    issueId: id,
    url: link.url,
    headSha: pr.headSha,
    branch,
    base: pr.description.base,
  };
}

// An issue can reference a receipt but cannot grant itself permission to
// push. A new request, halt, recreation, or different PR invalidates the grant.
function binding(i: Issue) {
  const m = i.metadata;
  return hash(
    i.createdAt,
    i.description,
    m.workgraph_followup_at,
    m.workgraph_halted_at,
  );
}

export function queuePush(i: Issue, r: Receipt, target: PushTarget) {
  r.pushTarget = { ...target, binding: binding(i) };
  r.summary =
    "Push queued for " +
    target.url +
    " after checks and independent review. The PR head must stay at " +
    target.headSha.slice(0, 7) +
    ".";
  r.results.push({
    projectId: target.projectId,
    issueId: i.id,
    outcome: "push-queued",
  });
}

export function pushReceipt(v: View, p: string, i: Issue) {
  const id = i.metadata.workgraphd_push_request;
  if (typeof id !== "string" || !id) return;
  const receipt = v.journal.receipt(id)?.body;
  const pin = receipt?.pushTarget;
  if (
    receipt?.hostId === v.hostId &&
    pin?.projectId === p &&
    pin.issueId === i.id &&
    pin.url === issuePullRequest(i)?.url &&
    pin.binding === binding(i)
  )
    return receipt;
}

function isAncestor(cwd: string, base: string, tip: string) {
  try {
    git(cwd, "merge-base", "--is-ancestor", base, tip);
    return true;
  } catch {
    return false;
  }
}

// The result snapshot is an internal commit whose parent was the checkout
// HEAD at verification. Never publish the snapshot itself or read live edits.
async function reviewedCommit(
  s: DeliverySource,
  pin: PushTarget,
  env: NodeJS.ProcessEnv,
) {
  const { tree, baseCommit } = verifiedTree(s.cwd, s.issue);
  const snapshot = s.issue.metadata.workgraph_result_commit;
  let tip = baseCommit;
  if (sha(snapshot)) {
    if (git(s.cwd, "rev-parse", snapshot + "^{tree}") !== tree)
      stop(
        "The saved snapshot differs from the reviewed tree. Nothing pushed.",
      );
    tip = git(s.cwd, "rev-parse", "--verify", snapshot + "^1");
  }
  if (!sha(tip) || !isAncestor(s.cwd, pin.headSha, tip))
    stop(
      "The approved result was not built on this PR head. Update the checkout and verify it again. Nothing pushed.",
    );
  if (git(s.cwd, "rev-parse", pin.headSha + "^{tree}") === tree)
    return pin.headSha;
  if (
    s.cwd === s.source &&
    tip !== pin.headSha &&
    git(s.cwd, "rev-parse", tip + "^{tree}") === tree
  ) {
    // Retain a completed commit chain where possible. When signing is required,
    // collapse unsigned worker commits into one signed, reviewed change.
    const range = git(
      s.cwd,
      "rev-list",
      "--max-count=51",
      pin.headSha + ".." + tip,
    ).split("\n");
    if (
      !signsCommits(s.source) ||
      (range.length <= 50 &&
        range.every((id) =>
          /^gpgsig(?:-sha256)? /m.test(
            git(s.cwd, "cat-file", "commit", id).split("\n\n", 1)[0]!,
          ),
        ))
    )
      return tip;
  }
  return prepareCommit(
    s,
    {
      baseCommit: pin.headSha,
      tree,
      title: s.title
        ? s.title
        : s.cwd !== s.source
          ? "Address review feedback on #" + pin.url.split("/").at(-1)
          : clean(s.issue.title, 180).replace(/\s+/g, " ").trim() ||
            "Update pull request",
    },
    env,
  );
}

export async function pushVerified(
  v: View,
  r: Receipt,
  pin: PushTarget,
  guard: () => Issue,
  external: () => void,
) {
  const { projectId: p, issueId: id } = pin;
  const source = v.deliverySource(p, id);
  const { commit, issue } = await pushTree(
    v.journal,
    r,
    pin,
    source,
    guard,
    () => pushTarget(v, p, guard()),
    external,
  );
  atomic(source.cwd, () => {
    // GitHub may have reported our own write before the local transaction.
    const next = v.raw(p, id);
    if (
      next.metadata.workgraph_workflow_run_id !==
        issue.metadata.workgraph_workflow_run_id ||
      issuePullRequest(next)?.url !== pin.url ||
      verifiedTree(source.cwd, next).tree !==
        issue.metadata.workgraph_accepted_tree
    )
      stop("The issue changed during delivery. Inspect " + pin.url + ".");
    patchIssue(
      source.cwd,
      id,
      {
        metadata: {
          workgraph_delivery: "published",
          workgraphd_delivery_url: pin.url,
          workgraphd_delivery_commit: commit,
          workgraphd_command: r.commandId,
          workgraphd_push_request: "",
        },
      },
      uiActor(),
    );
  });
  recordPush(r, pin, commit);
}

export async function pushTree(
  journal: View["journal"],
  r: Receipt,
  pin: PushTarget,
  source: DeliverySource,
  guard: () => Issue,
  refresh: () => Promise<PushTarget>,
  external: () => void,
) {
  const { remote } = destination(source);
  const opts = {
    cwd: source.cwd,
    timeout: 45000,
    killSignal: "SIGKILL" as const,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
    },
  };
  const ref = "refs/heads/" + pin.branch;
  const commit = await reviewedCommit(source, pin, opts.env);
  const fresh = await refresh();
  if (
    fresh.url !== pin.url ||
    fresh.branch !== pin.branch ||
    fresh.headSha !== pin.headSha ||
    fresh.base !== pin.base
  )
    stop(
      "PR branch or head changed while waiting for verification. Nothing pushed.",
    );
  const refs = await exec(
    "git",
    ["ls-remote", "--symref", remote, "HEAD", ref],
    opts,
  ).catch(() => stop("Could not check the GitHub branch. Nothing pushed."));
  const lines = refs.stdout.trimEnd().split("\n");
  const defaultRef = lines.find(
    (x) => x.startsWith("ref: refs/heads/") && x.endsWith("\tHEAD"),
  );
  if (
    !defaultRef ||
    defaultRef === "ref: " + ref + "\tHEAD" ||
    !lines.includes(pin.headSha + "\t" + ref)
  )
    stop("Branch changed or is the default branch. Nothing pushed.");
  const issue = guard();
  if (
    destination(source).remote !== remote ||
    verifiedTree(source.cwd, issue).tree !==
      git(source.cwd, "rev-parse", commit + "^{tree}") ||
    !isAncestor(source.cwd, pin.headSha, commit)
  )
    stop("Push target or reviewed change no longer matches. Nothing pushed.");
  if (commit !== pin.headSha) {
    // The ancestry proof guarantees fast-forward. The exact lease also
    // prevents recreating a deleted branch or pushing after a rewind.
    journal.pinPush(r, { ...pin, commit });
    external();
    try {
      await exec(
        "git",
        [
          "push",
          "--no-follow-tags",
          "--recurse-submodules=no",
          "--force-with-lease=" + ref + ":" + pin.headSha,
          remote,
          commit + ":" + ref,
        ],
        opts,
      );
    } catch {
      throw new HttpError(
        503,
        "Could not confirm the push of " +
          commit.slice(0, 7) +
          " to " +
          pin.url +
          ". Check the branch before retrying.",
      );
    }
  }
  return { commit, issue };
}

export function recordPush(r: Receipt, pin: PushTarget, commit: string) {
  r.summary =
    (commit === pin.headSha ? "Already current at " : "Pushed ") +
    commit.slice(0, 7) +
    " · " +
    pin.url;
  r.results.push({
    projectId: pin.projectId,
    issueId: pin.issueId,
    outcome: commit === pin.headSha ? "up-to-date" : "pushed",
  });
}
