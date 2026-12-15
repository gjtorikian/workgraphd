/**
 * Which cards need a person, and what for.
 *
 * One definition, used twice: the board marks these cards, and the server
 * lists them at GET /api/attention for anything that would rather ask than
 * watch (a chat bot, a menu-bar script). The server only answers the
 * question. It never tells anyone: whoever wants to know has to ask, so this
 * board needs to know nothing about who is asking.
 */
import { columnForIssue, isMerged } from "./columns.ts";
import { haltUnconfirmed, isHalted } from "./control.ts";
import { pendingDecision } from "./decision.ts";
import { issuePullRequest, issuePullRequestStatus } from "./pullRequest.ts";
import { reviewInFlight, reviewState } from "./review.ts";
import { isReviewQueue } from "./source.ts";
import type { Issue } from "./types.ts";

/** Why a card needs a person. */
export type AttentionKind =
  /** A run stopped to ask a question. */
  | "decision"
  /** A plan is parked until someone approves or rejects it. */
  | "plan"
  /** A run gave up and someone has to decide how to go on. */
  | "escalated"
  /** A worker's reservation expired while it held the card. */
  | "interrupted"
  /** A pull request review is finished and its findings are waiting. */
  | "review-ready"
  /** A pull request review did not finish. */
  | "review-failed"
  /** A pull request card with no review on the way. */
  | "unreviewed"
  /** An issue nobody has started: another tool left it unapproved. */
  | "draft"
  /** Work a person halted, waiting to be resumed. */
  | "halted"
  /** Finished work whose pull request has not merged, or whose result has
   * not been accepted. */
  | "delivered";

/** One card that needs a person, as GET /api/attention lists it. */
export interface AttentionItem {
  projectId: string;
  /** The repo's name on the board. */
  project: string;
  id: string;
  title: string;
  kind: AttentionKind;
  /** What to do next, in the words the card itself shows. */
  next: string;
  /** What there is to read before deciding: a review's findings, why a
   * review failed, or the question a run asked. Null when the card says it
   * all. */
  detail: string | null;
  /** The card's pull request, when it has one. */
  pullRequest: string | null;
  /** Where the card opens on the board, to append to the board's address. */
  path: string;
}

/** An expired claim is evidence of interruption, even before a server refresh.
 * Unclaimed review queues and completed work must never look interrupted. */
export function isInterrupted(issue: Issue, now: number): boolean {
  if (issue.legacy || isReviewQueue(issue) || !issue.lease?.holder)
    return false;
  const column = columnForIssue(issue);
  if (column !== "working" && column !== "reviewing") return false;
  const expires = Date.parse(issue.lease.expiresAt);
  return Number.isFinite(expires) && expires <= now;
}

/**
 * Why this card needs a person now, or null when it does not: it is moving
 * by itself, or it is finished.
 */
export function attentionFor(issue: Issue, now: number): AttentionKind | null {
  const column = columnForIssue(issue);
  // A merged pull request ends the card, whatever the card waited for.
  if (column === "done" && isMerged(issue)) return null;
  // Explicitly keeping a result local ends the operator's Inbox reminder
  // even if its linked pull request remains open.
  if (
    column === "done" &&
    issue.status === "closed" &&
    issue.metadata.workgraph_delivery === "kept"
  )
    return null;
  if (pendingDecision(issue)) return "decision";
  if (column === "draft") return isHalted(issue) ? "halted" : "draft";
  if (issue.phase === "plan_review") return "plan";
  if (column === "escalated") return "escalated";
  if (isInterrupted(issue, now)) return "interrupted";
  if (
    column === "reviewing" &&
    isReviewQueue(issue) &&
    !issue.metadata.workgraph_followup_at
  ) {
    // A review card needs a person once its review is in, or when none is
    // on the way. While one is queued or running there is nothing to do.
    if (reviewInFlight(issue)) return null;
    const state = reviewState(issue);
    return state === "done"
      ? "review-ready"
      : state === "failed"
        ? "review-failed"
        : "unreviewed";
  }
  if (
    column === "done" &&
    (issue.status !== "closed" || issuePullRequest(issue) !== null)
  ) {
    return "delivered";
  }
  return null;
}

export function needsAttention(issue: Issue, now: number): boolean {
  return attentionFor(issue, now) !== null;
}

/** A review card's next action, by where its Review PR run stands. */
const REVIEW_NEXT = {
  none: "Not reviewed yet. Open the card and choose Review PR, or review it yourself.",
  queued: "A review is queued. Its findings will appear in Activity.",
  running: "A review is running. Its findings will appear in Activity.",
  done: "Read the review in Activity, then merge or follow up.",
  failed: "The review did not finish. Open Activity for the reason.",
} as const;

const MERGED_NEXT = "Merged. The issue history is here when you need it.";

/** Describe the next action using recorded state, never an invented AI summary. */
export function nextStep(issue: Issue, now: number): string {
  if (haltUnconfirmed(issue))
    return "Retry halt to confirm the worker has stopped.";
  const column = columnForIssue(issue);
  if (column === "done" && isMerged(issue)) return MERGED_NEXT;
  const decision = pendingDecision(issue);
  if (decision) return decision.question;
  if (isHalted(issue)) return "Resume when you’re ready to continue this work.";
  if (isInterrupted(issue, now))
    return "Open Activity to inspect the interruption and recovery.";

  switch (column) {
    case "draft":
      return "Not started. Approve it to run it.";
    case "ready":
      return "Waiting for a coordinator to pick up this task.";
    case "working":
      return issue.phase === "planning"
        ? "Follow the implementation plan as it takes shape."
        : issue.phase === "revising"
          ? "Review feedback is being addressed. Follow progress in Activity."
          : "Follow implementation and worker reports in Activity.";
    case "reviewing":
      // No agent holds the issue here: the plan is parked on a human, and
      // the gate is pi-workgraph's own tool.
      if (issue.phase === "plan_review")
        return "Read the plan, then approve or reject it in pi with workgraph_approve_plan.";
      return isReviewQueue(issue) && !issue.metadata.workgraph_followup_at
        ? REVIEW_NEXT[reviewState(issue) ?? "none"]
        : issue.phase === "verifying"
          ? "Check verification and delivery results in Activity."
          : "Follow the review and its findings in Activity.";
    case "escalated":
      return "Inspect the escalation, then decide how to proceed.";
    case "done": {
      const pr = issuePullRequest(issue);
      const state = issuePullRequestStatus(issue)?.state;
      if (pr && state === "CLOSED")
        return "PR closed without merging. Review the outcome.";
      if (pr) return "Check the pull request and merge when ready.";
      return issue.status !== "closed"
        ? "Review the accepted result and close the issue."
        : "Completed. Open the issue to review or follow up.";
    }
  }
}
