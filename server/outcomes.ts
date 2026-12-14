/**
 * Outcome records, written by the board from what GitHub says about a card's
 * pull request.
 *
 * A close says that the work passed its gates. It does not say that the work
 * held up. pi-workgraph has a record for that second answer (its
 * src/outcome.ts) and a scorecard that counts the records, and it writes
 * neither by itself. The board already knows the fact that decides most of
 * them: what happened to the pull request that the run delivered.
 *
 *   - The pull request merged, and nobody wrote a commit for it after the
 *     run delivered it: `clean`.
 *   - It merged, and commits came after delivery: `needed_fixes`.
 *   - It closed and did not merge: `abandoned`.
 *
 * THE RECORD is pi-workgraph's own, in its own words, so `workgraph_status`
 * and `workgraph_scorecard` read it like any other: one comment,
 * `workgraph-outcome outcome {json}`, the `outcome-recorded` audit event, and
 * the compact copy in metadata.
 *
 * WHICH CLOSES ARE GRADED follows pi-workgraph's rule (`gradableClose`): the
 * issue is closed, an override did not close it, and it has the close stamp
 * of its latest run. The board adds one condition: that run delivered a
 * pull request, because the pull request is the evidence.
 *
 * WHAT COUNTS AS A FIX is a commit with one parent whose author date is
 * after the card's first delivery to that pull request. The author date
 * stays the same through a rebase, so a rebased branch does not read as a
 * branch full of fixes. A merge commit brings the base branch in and fixes
 * nothing. The trail holds the time of each delivery (the
 * `finalization-completed` audit event), so a follow-up run that pushed more
 * commits counts, and a follow-up that only merged does not.
 *
 * A ROUND is the time between two deliveries, or after the last one, in
 * which a fix was written. Three commits from one follow-up run are one
 * round.
 *
 * Invariants:
 *  - ANOTHER REPORTER WINS. A record that someone else wrote for the same
 *    close is left alone, except `unknown`, which says that nobody knew.
 *  - SILENCE IS NOT `clean`. When GitHub does not answer, nothing is
 *    written and the card is asked about again later.
 *  - A RECORD IS AN ANNOTATION. It changes no lifecycle state.
 */
import {
  compactOutcome,
  OUTCOME_KEY,
  OUTCOME_KINDS,
  OUTCOME_STATUS_KEY,
  type OutcomeKind,
} from "../shared/outcome.ts";
import { finalizationReceipt } from "../shared/finalization.ts";
import {
  issuePullRequestStatus,
  parsePullRequestUrl,
} from "../shared/pullRequest.ts";
import type { Issue, PullRequestStatus } from "../shared/types.ts";
import {
  isGhAuthFailure,
  isGhMissing,
  type PullRequestCommit,
} from "./github.ts";
import type { RegistryEntry } from "./registry.ts";
import {
  addComment,
  listComments,
  patchIssue,
  showIssue,
  type StoreComment,
  type StoreIssue,
} from "./store.ts";
import { uiActor } from "./workgraph.ts";

/** Marker opening an outcome record (pi-workgraph src/outcome.ts). */
export const OUTCOME_MARKER = "workgraph-outcome outcome ";
/** Marker opening a close stamp. The space keeps an amendment out. */
const STAMP_MARKER = "workgraph-proof stamp ";
/** The audit event that holds each run's delivery result. */
const DELIVERED_MARKER = "workgraph-lease finalization-completed ";
/** How pi-workgraph's override tool starts the reason of a close. */
const OVERRIDE_CLOSE_PREFIX = "override: ";
/** How this board signs its writes (server/workgraph.ts uiActor). */
const BOARD_ACTOR = /^pi-workgraph-ui@/;
/** pi-workgraph's cap on a record's summary. Ours stay far below it. */
const MAX_SUMMARY_CHARS = 400;

/** How long a card waits for another look after GitHub did not answer, or
 * while a step of pi-workgraph's own is expected to report. */
export const RETRY_MS = 30 * 60_000;

type Comment = Pick<StoreComment, "text" | "created_at" | "author">;

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The run that the newest close stamp names. A stamp that does not parse is
 * skipped, as pi-workgraph skips it. */
export function latestStampRun(comments: readonly Comment[]): string | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = comments[i]!.text;
    if (!body.startsWith(STAMP_MARKER)) continue;
    const run = text(
      jsonObject(body.slice(STAMP_MARKER.length))?.workflowRunId,
    );
    if (run) return run;
  }
  return null;
}

/** One successful delivery of a run to a pull request. */
export interface Delivery {
  workflowRunId: string;
  /** When the delivery was recorded, in milliseconds. */
  at: number;
}

/** Each successful delivery to `prUrl` on the trail, oldest first. */
export function deliveriesTo(
  comments: readonly Comment[],
  prUrl: string,
): Delivery[] {
  const wanted = parsePullRequestUrl(prUrl)?.url.toLowerCase();
  if (!wanted) return [];
  const deliveries: Delivery[] = [];
  for (const comment of comments) {
    if (!comment.text.startsWith(DELIVERED_MARKER)) continue;
    const event = jsonObject(comment.text.slice(DELIVERED_MARKER.length));
    const result = event?.result as Record<string, unknown> | undefined;
    const data = result?.data as Record<string, unknown> | undefined;
    const run = text(event?.workflowRunId);
    const at = Date.parse(comment.created_at);
    const delivered =
      typeof data?.prUrl === "string"
        ? parsePullRequestUrl(data.prUrl)?.url.toLowerCase()
        : undefined;
    if (
      !run ||
      !Number.isFinite(at) ||
      event?.outcome !== "success" ||
      result?.outcome !== "success" ||
      delivered !== wanted
    )
      continue;
    deliveries.push({ workflowRunId: run, at });
  }
  return deliveries.sort((a, b) => a.at - b.at);
}

/** An outcome record as read back from the trail. */
export interface RecordedOutcome {
  outcome: OutcomeKind;
  fixRounds?: number;
  actor?: string;
  data?: Record<string, unknown>;
}

/**
 * The newest valid outcome record for the close of `runId`. A record that
 * names another run grades an earlier close and is skipped; one that names
 * no run counts for any (pi-workgraph's `outcomeAmong`).
 */
export function recordedOutcome(
  comments: readonly Comment[],
  runId: string,
): RecordedOutcome | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i]!;
    if (!comment.text.startsWith(OUTCOME_MARKER)) continue;
    const record = jsonObject(comment.text.slice(OUTCOME_MARKER.length));
    const outcome = OUTCOME_KINDS.find((kind) => kind === record?.outcome);
    if (!record || !outcome || !text(record.summary)) continue;
    const recordedFor = text(record.workflowRunId);
    if (recordedFor && recordedFor !== runId) continue;
    const actor = text(record.actor) ?? text(comment.author);
    const data = record.data;
    return {
      outcome,
      ...(typeof record.fixRounds === "number"
        ? { fixRounds: record.fixRounds }
        : {}),
      ...(actor ? { actor } : {}),
      ...(data && typeof data === "object" && !Array.isArray(data)
        ? { data: data as Record<string, unknown> }
        : {}),
    };
  }
  return null;
}

export interface MergeGrade {
  outcome: "clean" | "needed_fixes";
  /** Present for `needed_fixes`. */
  fixRounds?: number;
  /** Commits written for the pull request after its first delivery. */
  commitsAfterDelivery: number;
}

/**
 * Grade a merged pull request from its commits and the deliveries to it.
 * `deliveries` has one entry or more, oldest first.
 */
export function gradeMerge(
  deliveries: readonly Delivery[],
  commits: readonly PullRequestCommit[],
): MergeGrade {
  const first = deliveries[0]!.at;
  const rounds = new Set<number>();
  let commitsAfterDelivery = 0;
  for (const commit of commits) {
    const at = Date.parse(commit.authoredAt);
    if (commit.parents > 1 || !(at > first)) continue;
    commitsAfterDelivery += 1;
    // The round is the last delivery that the commit came after.
    let round = 0;
    deliveries.forEach((delivery, index) => {
      if (at > delivery.at) round = index;
    });
    rounds.add(round);
  }
  return commitsAfterDelivery === 0
    ? { outcome: "clean", commitsAfterDelivery }
    : { outcome: "needed_fixes", fixRounds: rounds.size, commitsAfterDelivery };
}

/** What the board writes for one close. */
export interface OutcomeRecord {
  outcome: Exclude<OutcomeKind, "unknown">;
  fixRounds?: number;
  summary: string;
  data: Record<string, unknown>;
  workflowRunId: string;
}

export type Assessment =
  /** Write this. */
  | { kind: "record"; record: OutcomeRecord }
  /** A merged pull request is graded from its commits: fetch them. */
  | { kind: "needs-commits" }
  /** Nothing to write. `again` says whether a later look can differ. */
  | { kind: "skip"; reason: string; again: boolean };

const skip = (reason: string, again = false): Assessment => ({
  kind: "skip",
  reason,
  again,
});

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Decide what to record for one issue. Pure: the issue, its trail, and the
 * pull request's status are what was read; `commits` is what GitHub listed,
 * or undefined before anyone asked.
 */
export function assessOutcome(
  issue: StoreIssue,
  comments: readonly Comment[],
  status: PullRequestStatus,
  commits?: readonly PullRequestCommit[],
): Assessment {
  if (issue.status !== "closed") return skip("the issue is not closed");
  if (issue.close_reason?.startsWith(OVERRIDE_CLOSE_PREFIX))
    return skip("an override closed the issue, not the gate");
  const runId = latestStampRun(comments);
  const current = text(issue.metadata.workgraph_workflow_run_id);
  if (!runId || (current && current !== runId))
    return skip("the issue has no close stamp for its latest run");

  const ref = parsePullRequestUrl(status.url);
  if (!ref) return skip("the pull request link is not valid");
  const deliveries = deliveriesTo(comments, ref.url);
  if (deliveries.at(-1)?.workflowRunId !== runId)
    return skip("the run that closed the issue delivered no pull request");

  const existing = recordedOutcome(comments, runId);
  if (existing) {
    const ours =
      existing.actor !== undefined && BOARD_ACTOR.test(existing.actor);
    if (!ours && existing.outcome !== "unknown")
      return skip("another reporter recorded the outcome");
    if (ours && existing.data?.prState === status.state)
      return skip("the outcome is already recorded");
  } else if (issue.metadata[OUTCOME_STATUS_KEY] === "pending") {
    // An outcome step of pi-workgraph's own. When it stays silent, the
    // coordinator records `unknown`, and the next look replaces that.
    return skip("an outcome step is expected to report", true);
  }

  const data = {
    source: "pull-request",
    prUrl: ref.url,
    prState: status.state,
  };
  if (status.state === "CLOSED")
    return {
      kind: "record",
      record: {
        outcome: "abandoned",
        summary: `${ref.label} was closed and not merged.`,
        data,
        workflowRunId: runId,
      },
    };
  if (status.state !== "MERGED") return skip("the pull request is open", true);
  if (!commits) return { kind: "needs-commits" };

  const grade = gradeMerge(deliveries, commits);
  const fixes = plural(grade.commitsAfterDelivery, "commit", "commits");
  return {
    kind: "record",
    record:
      grade.outcome === "clean"
        ? {
            outcome: "clean",
            summary: `${ref.label} merged with no commit after delivery.`,
            data: { ...data, commitsAfterDelivery: 0 },
            workflowRunId: runId,
          }
        : {
            outcome: "needed_fixes",
            fixRounds: grade.fixRounds,
            summary: `${ref.label} merged with ${fixes} after delivery, in ${plural(grade.fixRounds ?? 1, "round", "rounds")}.`,
            data: {
              ...data,
              commitsAfterDelivery: grade.commitsAfterDelivery,
            },
            workflowRunId: runId,
          },
  };
}

/**
 * Write one record the way pi-workgraph's `recordOutcome` does: the comment,
 * the audit event, then the compact metadata. The comment is the record. A
 * failed audit write is reported and does not stop the rest.
 */
export function writeOutcome(
  cwd: string,
  issueId: string,
  record: OutcomeRecord,
  actor = uiActor(),
): void {
  const summary = record.summary.slice(0, MAX_SUMMARY_CHARS);
  const rounds =
    record.fixRounds !== undefined ? { fixRounds: record.fixRounds } : {};
  addComment(
    cwd,
    issueId,
    `${OUTCOME_MARKER}${JSON.stringify({
      outcome: record.outcome,
      ...rounds,
      summary,
      data: record.data,
      actor,
      workflowRunId: record.workflowRunId,
    })}`,
    actor,
  );
  try {
    addComment(
      cwd,
      issueId,
      `workgraph-lease outcome-recorded ${JSON.stringify({
        outcome: record.outcome,
        ...rounds,
        summary,
        actor,
        workflowRunId: record.workflowRunId,
      })}`,
      actor,
    );
  } catch (e) {
    console.error(
      `[pi-workgraph-ui] AUDIT WRITE FAILED (outcome-recorded ${issueId}): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  patchIssue(
    cwd,
    issueId,
    {
      metadata: {
        [OUTCOME_KEY]: compactOutcome(record),
        [OUTCOME_STATUS_KEY]: "recorded",
      },
    },
    actor,
  );
}

/**
 * The pull request that a closed card's run delivered, once GitHub says that
 * it merged or closed. Null for every other card, so this is the cheap test
 * that runs over a repo's cards on each change.
 */
export function settledDelivery(issue: Issue): PullRequestStatus | null {
  if (issue.status !== "closed") return null;
  const delivered = finalizationReceipt(issue.metadata).prUrl;
  const ref = delivered ? parsePullRequestUrl(delivered) : null;
  const status = issuePullRequestStatus(issue);
  if (
    !ref ||
    !status ||
    status.url.toLowerCase() !== ref.url.toLowerCase() ||
    status.state === "OPEN"
  )
    return null;
  return status;
}

/** "0" or "false" switches the records off. So does switching off the
 * background check of pull requests: both are what the board asks GitHub
 * without anyone asking it to. */
export function outcomesSwitchedOff(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.PWUI_OUTCOMES?.trim().toLowerCase();
  if (raw === "0" || raw === "false") return true;
  const poll = env.PWUI_GH_POLL_MS?.trim();
  return poll !== undefined && poll !== "" && Number(poll) <= 0;
}

export interface OutcomeRecorderDeps {
  registry: { get(id: string): RegistryEntry | null | undefined };
  /** The project store's last read of the repo. */
  issuesFor: (projectId: string) => readonly Issue[];
  /** server/github.ts fetchPullRequestCommits. */
  commits: (cwd: string, url: string) => Promise<PullRequestCommit[]>;
  /** A record was written: read the repo again. */
  onRecorded: (projectId: string) => void;
  /** Read at every look, so the switch needs no second place to live. */
  off?: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * The rule is a state, like autoReview.ts: the store calls `evaluate` when a
 * repo's cards change, and each card with a settled delivery is looked at one
 * time per server process. That covers a pull request that merged a second
 * ago and one that merged while the server was down. A card that already has
 * its record costs one read of its trail and no call to GitHub.
 */
export function createOutcomeRecorder(deps: OutcomeRecorderDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.error(line));
  const off = deps.off ?? (() => outcomesSwitchedOff());
  /** Per card and pull request state: the earliest time of the next look. */
  const nextLook = new Map<string, number>();
  /** One card at a time, so a start with many merged cards does not start
   * that many `gh` processes. */
  let queue: Promise<void> = Promise.resolve();
  let saidUnusable = false;

  /** True when the card is settled for this process. */
  async function grade(
    entry: RegistryEntry,
    issueId: string,
    status: PullRequestStatus,
  ): Promise<boolean> {
    const read = (commits?: readonly PullRequestCommit[]) => {
      const issue = showIssue(entry.path, issueId);
      return issue
        ? assessOutcome(
            issue,
            listComments(entry.path, issueId),
            status,
            commits,
          )
        : skip("the issue is gone");
    };
    let assessment = read();
    if (assessment.kind === "needs-commits") {
      // The issue is read again after the wait: a follow-up can reopen it
      // while GitHub answers.
      assessment = read(await deps.commits(entry.path, status.url));
    }
    if (assessment.kind === "skip") return !assessment.again;
    if (assessment.kind !== "record") return false;
    writeOutcome(entry.path, issueId, assessment.record);
    deps.onRecorded(entry.id);
    return true;
  }

  return {
    evaluate(projectId: string): void {
      if (off()) return;
      const entry = deps.registry.get(projectId);
      if (!entry) return;
      for (const issue of deps.issuesFor(projectId)) {
        const status = settledDelivery(issue);
        if (!status) continue;
        const run = text(issue.metadata.workgraph_workflow_run_id) ?? "";
        const key = [
          projectId,
          issue.id,
          run,
          status.url.toLowerCase(),
          status.state,
        ].join("\n");
        if ((nextLook.get(key) ?? 0) > now()) continue;
        // Set before the work: a record refreshes the repo, which lands back
        // here before the queue moves on.
        nextLook.set(key, Number.POSITIVE_INFINITY);
        queue = queue.then(async () => {
          try {
            if (!(await grade(entry, issue.id, status)))
              nextLook.set(key, now() + RETRY_MS);
          } catch (e) {
            nextLook.set(key, now() + RETRY_MS);
            // gh absent or logged out fails every card the same way, and
            // the pull request check already says so.
            if (isGhMissing(e) || isGhAuthFailure(e)) {
              if (saidUnusable) return;
              saidUnusable = true;
            }
            log(
              `[pi-workgraph-ui] no outcome recorded for ${entry.name} ${issue.id}: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        });
      }
    },
    /** Resolves when every look asked for so far is done (tests). */
    idle(): Promise<void> {
      return queue;
    },
  };
}
