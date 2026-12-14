/**
 * The all-repos board's read model: every watched repo's issues in one
 * snapshot, each tagged with the repo it lives in.
 *
 * Pure on purpose. The route hands in what the project store already holds,
 * so a board over 28 repos costs the same as a board over one.
 */
import { coordinatorInputs } from "../shared/coordinatorInput.ts";
import type {
  Issue,
  ProjectSummary,
  RunStatus,
  RunSummary,
  WorkSnapshot,
} from "../shared/types.ts";
import { withLivenessAll } from "./normalize.ts";

export interface WorkSources {
  projects: readonly ProjectSummary[];
  issuesFor: (projectId: string) => readonly Issue[];
  runFor: (projectId: string) => RunStatus;
}

/**
 * The activity log is the drawer's business; the board would pay for it on
 * every refetch and read none of it. The one thing the board needs that can
 * depend on the log — a coordinator stuck on a question, for coordinators too
 * old to report it directly — is worked out here, before the log is dropped.
 */
function summarizeRun(status: RunStatus): RunSummary {
  const { activity: _activity, ...summary } = status;
  return { ...summary, coordinatorInputs: coordinatorInputs(status) };
}

export function collectWork(sources: WorkSources, now: number): WorkSnapshot {
  const issues: WorkSnapshot["issues"] = [];
  for (const project of sources.projects) {
    // Liveness is recomputed against `now`, not the flag cached at read
    // time, so a lease that lapsed since the last read is not drawn live.
    const held = [...sources.issuesFor(project.id)];
    for (const issue of withLivenessAll(held, now)) {
      issues.push({
        ...issue,
        projectId: project.id,
        projectName: project.name,
      });
    }
  }
  return {
    projects: [...sources.projects],
    issues,
    runs: sources.projects.map((project) =>
      summarizeRun(sources.runFor(project.id)),
    ),
  };
}
