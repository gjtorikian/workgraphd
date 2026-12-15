import { finalizationReceipt } from "./finalization.ts";
import { issueSourceUrl } from "./source.ts";
import type { Issue, PullRequestStatus } from "./types.ts";

export function parsePullRequestUrl(candidate: string) {
  try {
    const url = new URL(candidate);
    const match = /^\/([\w-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/.*)?$/.exec(
      url.pathname,
    );
    if (
      url.protocol !== "https:" ||
      url.host !== "github.com" ||
      url.username ||
      url.password ||
      !match ||
      !Number.isSafeInteger(Number(match[3]))
    )
      return null;
    const repository = `${match[1]}/${match[2]}`;
    return {
      url: `https://github.com/${repository}/pull/${match[3]}`,
      label: `PR #${match[3]}`,
      repository,
    };
  } catch {
    return null;
  }
}

/** Only delivery receipts and source links identify this issue's own PR. */
export function issuePullRequest(issue: Issue) {
  for (const candidate of [
    typeof issue.metadata.workgraphd_delivery_url === "string"
      ? issue.metadata.workgraphd_delivery_url
      : undefined,
    finalizationReceipt(issue.metadata).prUrl,
    typeof issue.metadata.workgraph_followup_pr_url === "string"
      ? issue.metadata.workgraph_followup_pr_url
      : undefined,
    issueSourceUrl(issue),
  ]) {
    if (!candidate) continue;
    const ref = parsePullRequestUrl(candidate);
    if (ref) return ref;
  }
  return null;
}

/** Validate both GitHub replies and persisted observations before hiding work. */
export function parsePullRequestStatus(
  value: unknown,
): PullRequestStatus | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const ref = typeof row.url === "string" ? parsePullRequestUrl(row.url) : null;
  if (
    !ref ||
    !["OPEN", "CLOSED", "MERGED"].includes(String(row.state)) ||
    typeof row.checkedAt !== "string" ||
    !Number.isFinite(Date.parse(row.checkedAt))
  )
    return null;
  if (
    row.state === "MERGED" &&
    (typeof row.mergedAt !== "string" ||
      !Number.isFinite(Date.parse(row.mergedAt)))
  )
    return null;
  const result: PullRequestStatus = {
    url: ref.url,
    state: row.state as PullRequestStatus["state"],
    mergedAt: row.state === "MERGED" ? (row.mergedAt as string) : null,
    checkedAt: row.checkedAt,
  };
  if (
    typeof row.githubHead === "string" &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(row.githubHead)
  )
    result.githubHead = row.githubHead;
  if (
    row.checks === "passing" ||
    row.checks === "failing" ||
    row.checks === "pending" ||
    row.checks === "none" ||
    row.checks === "unknown"
  )
    result.checks = row.checks;
  for (const key of [
    "checksFailed",
    "checksTotal",
    "comments",
    "reviews",
  ] as const) {
    const n = row[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
      result[key] = n;
  }
  if (
    row.reviewDecision === "APPROVED" ||
    row.reviewDecision === "CHANGES_REQUESTED" ||
    row.reviewDecision === "REVIEW_REQUIRED"
  )
    result.reviewDecision = row.reviewDecision;
  if (
    typeof row.mergeState === "string" &&
    /^[A-Z_]{1,32}$/.test(row.mergeState)
  )
    result.mergeState = row.mergeState;
  if (typeof row.draft === "boolean") result.draft = row.draft;
  return result;
}

/** A new delivery URL must never inherit an older PR's merge status. */
export function issuePullRequestStatus(issue: Issue): PullRequestStatus | null {
  const ref = issuePullRequest(issue);
  const status = parsePullRequestStatus(issue.pullRequest);
  return ref && status && ref.url.toLowerCase() === status.url.toLowerCase()
    ? status
    : null;
}
