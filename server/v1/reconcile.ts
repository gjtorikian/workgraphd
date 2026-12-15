import type { DatabaseSync } from "node:sqlite";
import { parsePullRequestUrl } from "../../shared/pullRequest.ts";
import { fetchGithubPullRequest } from "../github.ts";
import { HttpError } from "../httpError.ts";
import { hash, type Receipt } from "./journal.ts";

type LinkedIssue = {
  target: { projectId: string; issueId: string };
  pullRequest?: { url: string; headSha?: string };
};

// Old receipts kept a scope hash and GitHub's refusal, but no action body.
// Only recover a target if both the issue and the PR in the refusal match.
export function mergeBinding(
  receipt: Receipt,
  scope: string,
  issues: readonly LinkedIssue[],
) {
  if (receipt.mergeTarget) {
    const t = receipt.mergeTarget;
    if (scope === hash(t.projectId, t.issueId)) return t;
    return;
  }
  const old =
    /^GitHub did not merge PR #(\d+): Pull request ([\w-]+\/[\w.-]+)#\1 is not mergeable: the base branch policy prohibits the merge\.?$/i.exec(
      receipt.summary,
    );
  if (!old) return;
  const url = "https://github.com/" + old[2] + "/pull/" + old[1];
  const matches = issues.filter(
    ({ target, pullRequest }) =>
      hash(target.projectId, target.issueId) === scope &&
      pullRequest?.url.toLowerCase() === url.toLowerCase(),
  );
  const issue = matches[0];
  if (matches.length !== 1 || !issue?.pullRequest?.headSha) return;
  const { projectId, issueId } = issue.target;
  return { projectId, issueId, url, headSha: issue.pullRequest.headSha };
}

export function unresolved(db: DatabaseSync, id: string, hostId: string) {
  const row = db
    .prepare(
      "SELECT scope,digest,body FROM receipts WHERE id=? AND resolution IS NULL AND json_extract(body,'$.state')='unknown'",
    )
    .get(id);
  if (!row)
    throw new HttpError(409, "No unresolved receipt. Refresh the Inbox.");
  const receipt = JSON.parse(String(row.body)) as Receipt;
  if (receipt.hostId !== hostId || receipt.commandId !== id)
    throw new HttpError(409, "Command does not match this host.");
  return { receipt, scope: String(row.scope), digest: String(row.digest) };
}

// GET only. Never resubmit the merge, infer success from CI, or clear an
// ambiguous network error just because a PR still looks open.
export async function verifyMerge(
  cwd: string,
  record: ReturnType<typeof unresolved>,
  issues: readonly LinkedIssue[],
) {
  const target = mergeBinding(record.receipt, record.scope, issues);
  const ref = target && parsePullRequestUrl(target.url);
  if (!target || !ref || ref.url !== target.url)
    throw new HttpError(
      409,
      "Cannot identify this merge. Inspect the original command and reconcile offline with evidence.",
    );
  const status = await fetchGithubPullRequest(cwd, target.url).catch(() => {
    throw new HttpError(
      503,
      "GitHub could not verify the outcome. Notice kept.",
    );
  });
  if (status.githubHead !== target.headSha)
    throw new HttpError(
      409,
      "The PR head differs from the recorded commit. Notice kept.",
    );
  const merged = status.state === "MERGED" && !!status.mergedAt;
  const refused =
    status.state === "OPEN" &&
    /is not mergeable: the base branch policy prohibits the merge\.?$/i.test(
      record.receipt.summary,
    );
  if (!merged && !refused)
    throw new HttpError(
      409,
      "GitHub has not confirmed this merge. Notice kept. No operation was retried.",
    );
  const label = ref.repository + "#" + ref.url.split("/").at(-1);
  const outcome = merged
    ? "merged"
    : "merge refused, still open" +
      (status.reviewDecision === "APPROVED" ? ", approved" : "");
  const summary = label + " · " + outcome + " · " + target.headSha.slice(0, 8);
  const evidence =
    summary +
    " · GitHub " +
    status.checkedAt +
    " · " +
    target.headSha +
    (merged ? " · merged " + status.mergedAt : "");
  return { target, status, summary, evidence };
}

// A narrow compare-and-set. Preserve the original receipt and digest, including
// failed replies. A second device, a pending operation or a changed receipt wins.
export function resolveVerified(
  db: DatabaseSync,
  record: ReturnType<typeof unresolved>,
  evidence: string,
) {
  const updated = db
    .prepare(
      "UPDATE receipts SET resolution=? WHERE id=? AND scope=? AND digest=? AND resolution IS NULL AND json_extract(body,'$.state')='unknown'",
    )
    .run(evidence, record.receipt.commandId, record.scope, record.digest);
  if (updated.changes !== 1)
    throw new HttpError(409, "Receipt changed. Refresh the Inbox.");
}
