/**
 * Demand-driven coordinator lifecycle: a project has a coordinator while it
 * has lifecycle work for one, and loses it after a quiet stretch.
 *
 * An idle coordinator is ~215 MB of pi session doing nothing.
 * With this, live coordinators = projects with claimable or in-flight work,
 * bounded by what a human approved rather than by the size of the registry.
 *
 * Human intent wins: Stop parks auto-launch for that project until the next
 * Launch. Auto-launches are spaced RELAUNCH_GAP_MS apart, so a coordinator
 * that dies on boot (credentials, pi missing) keeps its error visible in the
 * panel instead of flapping. A preflight refusal (pi-workgraph not installed)
 * throws before any record exists, so it only reaches the server log.
 */
import { isHalted } from "../shared/control.ts";
import { pendingDecision } from "../shared/decision.ts";
import type { Issue, RunStatus, WorkgraphPhase } from "../shared/types.ts";
import { isLive } from "./runs.ts";

/** Quiet time (no work in COORDINATOR_PHASES) before a live run is stopped. */
export const IDLE_STOP_MS = 10 * 60 * 1000;
/** Minimum spacing between auto-launches of one project. */
export const RELAUNCH_GAP_MS = 5 * 60 * 1000;
/** Backstop cadence; store refreshes evaluate immediately. */
export const CHECK_MS = 60_000;

/** Phases a coordinator claims (ready) or supervises and recovers (the rest).
 * Review-queue PR imports and legacy rows have no phase and never count. */
const COORDINATOR_PHASES: ReadonlySet<WorkgraphPhase> = new Set([
  "ready",
  "planning",
  "implementing",
  "revising",
  "reviewing",
  "verifying",
]);

/** True when any issue is claimable or in flight. Halted and
 * decision-pending issues are parked on a human and never count. */
export function wantsCoordinator(issues: readonly Issue[]): boolean {
  return issues.some(
    (issue) =>
      issue.status !== "closed" &&
      issue.phase !== null &&
      COORDINATOR_PHASES.has(issue.phase) &&
      !isHalted(issue) &&
      !pendingDecision(issue),
  );
}

export interface AutoRunDeps {
  registry: { list(): { id: string }[] };
  /** The project store's last read of the repo. */
  issuesFor: (projectId: string) => readonly Issue[];
  runs: {
    launch(projectId: string): Promise<RunStatus>;
    stop(projectId: string): Promise<RunStatus>;
    status(projectId: string): RunStatus;
  };
  now?: () => number;
  paused?: Set<string>;
  onPause?: (id: string, paused: boolean) => void;
}

export function createAutoRun(deps: AutoRunDeps) {
  const now = deps.now ?? Date.now;
  /** Human Stop → no auto-launch until a human Launch. */
  const paused = deps.paused ?? new Set<string>();
  const idleSince = new Map<string, number>();
  const lastLaunchAt = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | null = null;

  function evaluate(projectId: string): void {
    const wants = wantsCoordinator(deps.issuesFor(projectId));
    const live = isLive(deps.runs.status(projectId).state);
    const t = now();
    if (wants) {
      idleSince.delete(projectId);
      if (live || paused.has(projectId)) return;
      if (t - (lastLaunchAt.get(projectId) ?? -Infinity) < RELAUNCH_GAP_MS)
        return;
      lastLaunchAt.set(projectId, t);
      deps.runs.launch(projectId).catch((e: unknown) => {
        console.error(
          `[pi-workgraph-ui] auto-launch failed for ${projectId}:`,
          e instanceof Error ? e.message : String(e),
        );
      });
      return;
    }
    if (!live) {
      idleSince.delete(projectId);
      return;
    }
    const since = idleSince.get(projectId);
    if (since === undefined) {
      idleSince.set(projectId, t);
      return;
    }
    if (t - since < IDLE_STOP_MS) return;
    idleSince.delete(projectId);
    deps.runs.stop(projectId).catch(() => undefined);
  }

  function evaluateAll(): void {
    for (const entry of deps.registry.list()) evaluate(entry.id);
  }

  return {
    evaluate,
    start(): void {
      if (timer) return;
      timer = setInterval(evaluateAll, CHECK_MS);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
    /** Human Launch: resumes auto-management, then launches. */
    manualLaunch(projectId: string): Promise<RunStatus> {
      deps.onPause?.(projectId, false);
      paused.delete(projectId);
      return deps.runs.launch(projectId);
    },
    /** Human Stop: parks auto-launch until the next human Launch. */
    manualStop(projectId: string): Promise<RunStatus> {
      deps.onPause?.(projectId, true);
      paused.add(projectId);
      idleSince.delete(projectId);
      return deps.runs.stop(projectId);
    },
    status(projectId: string): RunStatus {
      return {
        ...deps.runs.status(projectId),
        autoPaused: paused.has(projectId),
      };
    },
  };
}
