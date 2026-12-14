/**
 * Presentation logic for a repo's coordinator run — deliberately free of
 * React so the badge mapping and the residual-lease honesty check are
 * unit-testable.
 */
import type { RunState, RunStatus } from "../types.ts";

/** What the state badge shows; `tone` keys the `board-run-badge--<tone>` CSS. */
export interface RunBadge {
  label: string;
  tone: "pulse" | "ok" | "warn" | "muted" | "err";
}

/**
 * State → badge, exhaustive by construction: a new RunState member fails
 * compilation here before it can render as a blank badge.
 */
export function runBadge(
  state: RunState,
  exitCode: number | null,
  waitingForInput = false,
): RunBadge {
  switch (state) {
    case "starting":
      return { label: "starting", tone: "pulse" };
    case "running":
      return waitingForInput
        ? { label: "waiting for input", tone: "warn" }
        : { label: "running", tone: "ok" };
    case "stopping":
      return { label: "stopping", tone: "warn" };
    case "stopped":
      return { label: "stopped", tone: "muted" };
    case "exited":
      // A clean exit is unremarkable. Anything else — non-zero, or a signal
      // death recorded as a null code — is the coordinator dying on its own.
      return exitCode === 0
        ? { label: "exited 0", tone: "muted" }
        : {
            label: exitCode === null ? "exited" : `exited ${exitCode}`,
            tone: "err",
          };
    case "failed-to-start":
      return { label: "failed", tone: "err" };
    default: {
      const unmapped: never = state;
      return unmapped;
    }
  }
}

/**
 * The one action offered per state: a run never shows a Launch and a Stop at
 * once, and while a stop is draining it offers nothing.
 */
export function runAction(state: RunState): "launch" | "stop" | "wait" {
  switch (state) {
    case "starting":
    case "running":
      return "stop";
    case "stopping":
      return "wait";
    case "stopped":
    case "exited":
    case "failed-to-start":
      return "launch";
    default: {
      const unmapped: never = state;
      return unmapped;
    }
  }
}

/**
 * The honesty check the SIGTERM/SIGKILL decision owes the user: after a hard
 * kill (the SIGKILL fallback in runs.ts), workgraph leases survive up to
 * their TTL, so the badge reads terminal while cards in that repo still show
 * a live lease. When both are true the run says so instead of letting them
 * contradict each other.
 *
 * `startedAt` gates the note to runs THIS server actually started: the
 * never-run idle default is also `state: "stopped"` (startedAt null), and a
 * pi launched from a terminal holds leases its own coordinator keeps
 * renewing — "expiring on their own" would be a lie there.
 */
export function residualLeases(
  status: Pick<RunStatus, "state" | "startedAt">,
  liveLeases: number,
): boolean {
  return (
    status.startedAt !== null &&
    runAction(status.state) === "launch" &&
    liveLeases > 0
  );
}
