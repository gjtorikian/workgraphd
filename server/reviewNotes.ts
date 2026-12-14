/**
 * What a pull request review left on its card, read back.
 *
 * A review's outcome is a comment (`pwui-review result {json}` or
 * `pwui-review failed {json}`, see server/reviewer.ts). Activity renders it;
 * this is the same record for code that needs the text itself: the list of
 * cards that need a person, and a follow-up run that should not have to find
 * the same problems again.
 */
import { REVIEW_PREFIX } from "../shared/review.ts";
import { listComments } from "./store.ts";

export type ReviewNote =
  { kind: "result"; findings: string } | { kind: "failed"; reason: string };

/** The latest review outcome on a card, or null when it has none that can be
 * read. A newer outcome replaces an older one: a second review supersedes
 * the first. */
export function latestReviewNote(
  repoPath: string,
  issueId: string,
): ReviewNote | null {
  const comments = listComments(repoPath, issueId);
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const text = comments[i]!.text;
    for (const kind of ["result", "failed"] as const) {
      const prefix = `${REVIEW_PREFIX} ${kind} `;
      if (!text.startsWith(prefix)) continue;
      try {
        const payload: unknown = JSON.parse(text.slice(prefix.length));
        if (!payload || typeof payload !== "object") break;
        const value = (payload as Record<string, unknown>)[
          kind === "result" ? "findings" : "reason"
        ];
        if (typeof value !== "string" || value.trim() === "") break;
        return kind === "result"
          ? { kind, findings: value.trim() }
          : { kind, reason: value.trim() };
      } catch {
        // A comment that only looks like an outcome is not one.
      }
    }
  }
  return null;
}
