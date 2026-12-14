import { columnForIssue } from "../columns.ts";
import { reviewState } from "../review.ts";
import { isReviewQueue } from "../source.ts";
import { isInterrupted } from "../attention.ts";
import type { Issue } from "../types.ts";

// Decided in shared/attention.ts, where the server can use it too.
export { isInterrupted };

const PHASE_DETAILS = {
  planning: {
    label: "Planning",
    description: "Preparing the implementation plan.",
  },
  plan_review: {
    label: "Plan ready",
    description: "The plan is recorded and waiting for your approval.",
  },
  implementing: {
    label: "Implementing",
    description: "Making and testing code changes.",
  },
  revising: { label: "Revising", description: "Addressing review feedback." },
  reviewing: {
    label: "Reviewing",
    description: "Reviewing the proposed changes.",
  },
  verifying: {
    label: "Verifying",
    description: "Checking and delivering the reviewed changes.",
  },
} as const;

const REVIEW_DETAILS = {
  queued: {
    label: "Review queued",
    description: "Waiting for its turn; one review runs at a time.",
  },
  running: {
    label: "Reviewing",
    description: "A review of this pull request is running.",
  },
  done: {
    label: "Review ready",
    description: "The findings are in Activity.",
  },
  failed: {
    label: "Review did not finish",
    description: "Open Activity for the reason.",
  },
} as const;

/** Where a pull request review card's own review stands, if one was asked
 * for. A card that was sent a follow-up is ordinary work again. */
export function reviewProgress(issue: Issue) {
  if (!isReviewQueue(issue) || issue.metadata.workgraph_followup_at)
    return null;
  const state = reviewState(issue);
  return state ? REVIEW_DETAILS[state] : null;
}

export function cardProgress(issue: Issue, now: number) {
  if (isInterrupted(issue, now)) {
    return {
      label: "Interrupted",
      description:
        "The worker's reservation expired. Open details for recovery information.",
      interrupted: true,
    };
  }
  const column = columnForIssue(issue);
  const review = reviewProgress(issue);
  if (review && column === "reviewing")
    return { ...review, interrupted: false };
  const phase = issue.phase;
  if (
    phase &&
    ((column === "working" &&
      (phase === "planning" ||
        phase === "implementing" ||
        phase === "revising")) ||
      (column === "reviewing" &&
        (phase === "verifying" ||
          phase === "reviewing" ||
          phase === "plan_review")))
  ) {
    return { ...PHASE_DETAILS[phase], interrupted: false };
  }
  return null;
}
