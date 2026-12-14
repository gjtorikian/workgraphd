/**
 * Where a pull request review card's review stands.
 *
 * A review is a one-shot Pi session this UI starts when asked (the Review PR
 * step). Its progress rides on the card in `pwui_*` metadata, the same
 * namespace as the card's provenance: nothing in pi-workgraph reads it. The
 * findings themselves are a comment on the card, which is what Activity shows.
 */
import type { Issue } from "./types.ts";

export const REVIEW_STATE_KEY = "pwui_review_state";
/** ISO time of the last state change. */
export const REVIEW_AT_KEY = "pwui_review_at";

/** Comment prefix for a review's outcome: `pwui-review result {json}` or
 * `pwui-review failed {json}`. The Merge button adds `pwui-review merged
 * {json}`: the verdict of the person who read the review. */
export const REVIEW_PREFIX = "pwui-review";

export type ReviewState = "queued" | "running" | "done" | "failed";

const STATES: readonly ReviewState[] = ["queued", "running", "done", "failed"];

export function reviewStateOf(
  metadata: Record<string, unknown>,
): ReviewState | null {
  const raw = metadata[REVIEW_STATE_KEY];
  return typeof raw === "string" && (STATES as readonly string[]).includes(raw)
    ? (raw as ReviewState)
    : null;
}

export function reviewState(issue: Issue): ReviewState | null {
  return reviewStateOf(issue.metadata);
}

/** Queued or running: a second request would only wait behind the first. */
export function reviewInFlight(issue: Issue): boolean {
  const state = reviewState(issue);
  return state === "queued" || state === "running";
}
