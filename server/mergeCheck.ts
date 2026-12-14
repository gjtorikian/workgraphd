/**
 * Before the board says that a card needs a person, it asks GitHub whether
 * the card's pull request is merged.
 *
 * A merged pull request ends a card (shared/columns.ts). The background check
 * of pull requests runs once each ten minutes (server/github.ts). A run can
 * merge a pull request and then stop with a question, or close the issue.
 * Without this rule, such a card says "needs you" until the next background
 * check, and each reader of GET /api/attention tells the user so.
 *
 * The rule is a state, like autoReview.ts: the store calls it when the cards
 * of a repo change. It asks one time when a card comes to need a person, not
 * on each change. A card that moves on and stops again gets a new check.
 */
import { needsAttention } from "../shared/attention.ts";
import { isMerged } from "../shared/columns.ts";
import { issuePullRequest } from "../shared/pullRequest.ts";
import type { Issue } from "../shared/types.ts";

export interface MergeCheckDeps {
  /** The project store's last read of the repo. */
  issuesFor: (projectId: string) => readonly Issue[];
  /** Check the pull requests of one repo now. It must not throw. */
  check: (projectId: string) => Promise<void>;
  now?: () => number;
}

/**
 * The cards that wait for a person and have a pull request that is possibly
 * merged. The key holds the link, so a new pull request gets its own check.
 */
export function awaitsMergeCheck(issues: readonly Issue[], now: number) {
  const keys = new Set<string>();
  for (const issue of issues) {
    const ref = issuePullRequest(issue);
    if (ref && !isMerged(issue) && needsAttention(issue, now))
      keys.add(`${issue.id} ${ref.url.toLowerCase()}`);
  }
  return keys;
}

export function createMergeCheck(deps: MergeCheckDeps) {
  const now = deps.now ?? Date.now;
  /** Per repo: the cards that waited at the last look. */
  const seen = new Map<string, Set<string>>();

  return {
    evaluate(projectId: string): void {
      const waiting = awaitsMergeCheck(deps.issuesFor(projectId), now());
      const before = seen.get(projectId);
      seen.set(projectId, waiting);
      for (const key of waiting) {
        if (before?.has(key)) continue;
        // One check covers each pull request of the repo.
        void deps.check(projectId).catch(() => undefined);
        return;
      }
    },
  };
}
