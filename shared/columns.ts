import { isReviewQueue } from "./source.ts";
import { haltUnconfirmed, isHalted } from "./control.ts";
import { pendingDecision } from "./decision.ts";
import { issuePullRequestStatus } from "./pullRequest.ts";
import type { BoardColumn, Issue, WorkgraphPhase } from "./types.ts";

export const BOARD_COLUMNS: readonly BoardColumn[] = [
  "draft",
  "ready",
  "working",
  "reviewing",
  "done",
  "escalated",
] as const;

export const COLUMN_LABELS: Record<BoardColumn, string> = {
  // Nothing lands here by being added: new work starts ready. It holds
  // what a person stopped, and issues another tool left unapproved.
  draft: "Paused",
  ready: "Ready",
  working: "Working",
  reviewing: "Reviewing",
  done: "Done",
  // pi-workgraph calls this state escalated. On the board it is where work
  // lands when it could not go on without a person, which reads as Failed.
  escalated: "Failed",
};

const PHASE_COLUMN: Record<WorkgraphPhase, BoardColumn> = {
  draft: "draft",
  ready: "ready",
  planning: "working",
  // A plan parked for a human's approval. Reviewing is the lane for work that
  // is under review, and this is a review — the reviewer is just a person.
  plan_review: "reviewing",
  implementing: "working",
  revising: "working",
  reviewing: "reviewing",
  verifying: "reviewing",
  accepted: "done",
  escalated: "escalated",
};

/** True when GitHub confirmed that the card's own pull request is merged. */
export function isMerged(issue: Issue): boolean {
  return issuePullRequestStatus(issue)?.state === "MERGED";
}

/**
 * Map an issue to exactly one board column.
 *
 * A merged pull request ends a card that waits for a person. The work is on
 * the base branch, so a question, a pause, a parked plan, or a failed run has
 * nothing left to decide, and the card is Done. A card that a run can still
 * claim or hold stays where it is: someone asked for more work on it. The
 * store keeps what it says; only the column changes.
 */
export function columnForIssue(issue: Issue): BoardColumn {
  const column = storedColumn(issue);
  const waitsForPerson =
    column === "draft" ||
    column === "escalated" ||
    issue.phase === "plan_review";
  // A worker that did not confirm its halt can still be at work.
  return waitsForPerson && isMerged(issue) && !haltUnconfirmed(issue)
    ? "done"
    : column;
}

/**
 * The column that the store alone gives an issue.
 *
 * Closed always wins (an accepted-then-closed issue is Done). Review-queue
 * items (imported GitHub PRs — plain rows, never lifecycle-managed) sit in
 * Reviewing until they close; blocked ones park in Escalated. Lifecycle
 * issues follow their phase. Legacy issues (no lifecycle metadata) fall back
 * to their status: blocked → escalated column, in_progress → working,
 * everything else → draft (they are unapproved by definition).
 */
function storedColumn(issue: Issue): BoardColumn {
  if (pendingDecision(issue)) return "escalated";
  if (isHalted(issue)) return "draft";
  if (issue.status === "closed") {
    return "done";
  }
  if (isReviewQueue(issue) && !issue.metadata.workgraph_followup_at) {
    if (isMerged(issue)) return "done";
    return issue.status === "blocked" ? "escalated" : "reviewing";
  }
  if (issue.phase) {
    return PHASE_COLUMN[issue.phase];
  }
  if (issue.status === "blocked") {
    return "escalated";
  }
  if (issue.status === "in_progress") {
    return "working";
  }
  return "draft";
}

export function emptyColumnCounts(): Record<BoardColumn, number> {
  return {
    draft: 0,
    ready: 0,
    working: 0,
    reviewing: 0,
    done: 0,
    escalated: 0,
  };
}
