/**
 * Pull request reviews that start themselves: a review card that sits in
 * Reviewing and has never been reviewed gets its review, without anyone opening
 * the card.
 *
 * It is the same idea as autoRun.ts, for the one kind of Reviewing card no
 * coordinator touches. An issue under review belongs to a coordinator, which
 * autoRun starts. A pull request review card belongs to nobody, so without
 * this it waits for a button inside its drawer, and nothing on the board says
 * so.
 *
 * The rule is a state, not an event: it is checked whenever a repo's cards
 * change and again every minute, so it covers a card that was imported while
 * the server was down as well as one imported a second ago. One review per
 * card is asked for per server process. A review that fails stays failed
 * until someone presses Review again, so a broken review cannot run in a
 * loop; starting the server again is what gives an unreviewed card another
 * try.
 */
import { columnForIssue } from "../shared/columns.ts";
import {
  issuePullRequest,
  issuePullRequestStatus,
} from "../shared/pullRequest.ts";
import { reviewState } from "../shared/review.ts";
import { isReviewQueue } from "../shared/source.ts";
import type { PrReviewStep } from "../shared/steps.ts";
import type { Issue } from "../shared/types.ts";
import type { RegistryEntry } from "./registry.ts";
import type { ReviewJob } from "./reviewer.ts";

/** Backstop cadence; store refreshes evaluate immediately. */
export const CHECK_MS = 60_000;

/**
 * True for a review card that is waiting in Reviewing and has never had a
 * review: not queued, running, finished, or failed. A halted, blocked, or
 * closed card is not in Reviewing, and a pull request that was closed without
 * merging has nothing left to review.
 */
export function wantsReview(issue: Issue): boolean {
  return (
    isReviewQueue(issue) &&
    columnForIssue(issue) === "reviewing" &&
    reviewState(issue) === null &&
    issuePullRequest(issue) !== null &&
    issuePullRequestStatus(issue)?.state !== "CLOSED"
  );
}

export interface AutoReviewDeps {
  registry: {
    list(): RegistryEntry[];
    get(id: string): RegistryEntry | null;
  };
  /** The project store's last read of the repo. */
  issuesFor: (projectId: string) => readonly Issue[];
  /** The PR review row as saved now. Read at every check, so switching it
   * off stops new reviews without a restart. */
  step: () => PrReviewStep;
  /** server/reviewer.ts request. Throws when a review cannot be queued. */
  request: (job: ReviewJob) => void;
}

export function createAutoReview(deps: AutoReviewDeps) {
  /** Cards a review was already asked for by this process. */
  const asked = new Set<string>();
  let timer: ReturnType<typeof setInterval> | null = null;

  function evaluate(projectId: string): void {
    const step = deps.step();
    if (!step.auto) return;
    const project = deps.registry.get(projectId);
    if (!project) return;
    for (const issue of deps.issuesFor(projectId)) {
      if (!wantsReview(issue)) continue;
      const key = `${projectId}\n${issue.id}`;
      if (asked.has(key)) continue;
      // Recorded before the request: queueing the review writes to the card,
      // which refreshes the repo and lands back here before this loop ends.
      asked.add(key);
      const pr = issuePullRequest(issue);
      if (!pr) continue;
      try {
        deps.request({
          project,
          issueId: issue.id,
          prUrl: pr.url,
          step: { skills: step.skills, extra: step.extra },
        });
      } catch (e) {
        console.error(
          `[pi-workgraph-ui] could not start the review of ${issue.id} in ${project.name}:`,
          e instanceof Error ? e.message : String(e),
        );
      }
    }
  }

  function evaluateAll(): void {
    for (const entry of deps.registry.list()) evaluate(entry.id);
  }

  return {
    evaluate,
    evaluateAll,
    start(): void {
      if (timer) return;
      timer = setInterval(evaluateAll, CHECK_MS);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
