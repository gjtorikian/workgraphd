/**
 * Pure core of the all-repos board: how one snapshot of every watched repo
 * becomes what the board draws. No React here, so it is all unit-testable.
 */
import { columnForIssue } from "../columns.ts";
import type {
  ProjectSummary,
  RunSummary,
  WorkIssue,
  WorkSnapshot,
} from "../types.ts";
type IssueRef = { projectId: string; issueId: string };
import { leaseIsLive } from "./lease.ts";
import { runAction } from "./run.ts";

/** Issue ids are only unique within a repo; this is unique across the board. */
export function issueKey(issue: { projectId: string; id: string }): string {
  return `${issue.projectId}/${issue.id}`;
}

/** Re-read an issue out of the current snapshot. The board holds refs, never
 * issue objects, so a refresh can never leave a stale card or drawer behind. */
export function findIssue(
  issues: readonly WorkIssue[],
  ref: IssueRef | null,
): WorkIssue | null {
  if (!ref) return null;
  return (
    issues.find(
      (issue) => issue.projectId === ref.projectId && issue.id === ref.issueId,
    ) ?? null
  );
}

/** How many issues each repo has on the board right now. */
export function issueCounts(issues: readonly WorkIssue[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const issue of issues) {
    counts.set(issue.projectId, (counts.get(issue.projectId) ?? 0) + 1);
  }
  return counts;
}

export interface RepoRun {
  project: ProjectSummary;
  run: RunSummary;
  /** Approved issues waiting in Ready. */
  ready: number;
  /** Issues an agent holds right now. */
  liveLeases: number;
  /** Unanswered coordinator questions. */
  inputs: NonNullable<RunSummary["coordinatorInputs"]>;
}

/** Each repo's coordinator next to the work it would act on. */
export function repoRuns(snapshot: WorkSnapshot, now: number): RepoRun[] {
  const runs = new Map(snapshot.runs.map((run) => [run.projectId, run]));
  const ready = new Map<string, number>();
  const live = new Map<string, number>();
  for (const issue of snapshot.issues) {
    if (columnForIssue(issue) === "ready") {
      ready.set(issue.projectId, (ready.get(issue.projectId) ?? 0) + 1);
    }
    if (leaseIsLive(issue.lease, now)) {
      live.set(issue.projectId, (live.get(issue.projectId) ?? 0) + 1);
    }
  }
  const out: RepoRun[] = [];
  for (const project of snapshot.projects) {
    const run = runs.get(project.id);
    if (!run) continue;
    out.push({
      project,
      run,
      ready: ready.get(project.id) ?? 0,
      liveLeases: live.get(project.id) ?? 0,
      inputs: run.coordinatorInputs ?? [],
    });
  }
  return out;
}

/**
 * Ready is approval, not a running coordinator: approved work in a repo whose
 * coordinator is down and that no agent holds will sit there until a human
 * launches one. Auto-launch covers the common case, so this is what is left
 * when it could not (a failed start) or was told not to (a human Stop).
 */
export function needsLaunch(repo: RepoRun): boolean {
  return (
    repo.ready > 0 &&
    repo.liveLeases === 0 &&
    runAction(repo.run.state) === "launch"
  );
}

/** A coordinator worth listing: live, or stopped in a way a human should see. */
export function isNotable(repo: RepoRun): boolean {
  return (
    runAction(repo.run.state) !== "launch" ||
    repo.run.state === "failed-to-start" ||
    (repo.run.state === "exited" && repo.run.exitCode !== 0) ||
    repo.run.autoPaused === true ||
    needsLaunch(repo)
  );
}
