import type {
  Issue,
  RunActivityEntry,
  RunStatus,
  WorkerExecution,
  WorkerExecutionState,
} from "./types.ts";
import { issueRunId } from "./progress.ts";

export const EXECUTION_CAP = 128;
export const QUIET_AFTER_MS = 90_000;
const TERMINAL = new Set<WorkerExecutionState>([
  "succeeded",
  "failed",
  "interrupted",
  "finished",
]);

/** Old observers called acceptance "started". Treat that legacy wording as
 * acceptance, never as proof that a child has run. */
export function reportedExecutionState(
  entry: RunActivityEntry,
): WorkerExecutionState | undefined {
  if (entry.executionState) return entry.executionState;
  if (!entry.role) return undefined;
  if (entry.kind === "tool" || entry.kind === "message") return "working";
  if (
    / worker finished: (failure|failed|blocked|error)\b/i.test(entry.summary) ||
    /^Worker could not start:/i.test(entry.summary)
  )
    return "failed";
  if (/ worker finished: success\b/i.test(entry.summary)) return "succeeded";
  if (/cancelled|canceled|interrupted/i.test(entry.summary))
    return "interrupted";
  if (/ started$| accepted$/i.test(entry.summary)) return "accepted";
  if (/ requested$/i.test(entry.summary)) return "requested";
  return undefined;
}

export function meaningfulReport(entry: RunActivityEntry): boolean {
  return !/^(progress|Worker reported progress|Worker activity observed)$/i.test(
    entry.summary.trim(),
  );
}

export function retainExecution(
  previous: readonly WorkerExecution[],
  entry: RunActivityEntry,
): WorkerExecution[] {
  const state = reportedExecutionState(entry);
  if (
    !state ||
    !entry.issueId ||
    !entry.workflowRunId ||
    !Number.isFinite(Date.parse(entry.at))
  )
    return [...previous];
  const matches = (e: WorkerExecution) =>
    e.issueId === entry.issueId &&
    e.workflowRunId === entry.workflowRunId &&
    (entry.executionId
      ? e.executionId === entry.executionId
      : !e.executionId && e.role === entry.role);
  const old = previous.find(matches);
  if (
    old &&
    (Date.parse(entry.at) < Date.parse(old.updatedAt) ||
      (TERMINAL.has(old.state) &&
        !(state === "requested" && !entry.executionId)))
  )
    return [...previous];
  // Delayed queue/start notifications cannot rewind observed worker activity.
  if (
    old?.state === "working" &&
    ["queued", "accepted", "starting", "requested"].includes(state)
  )
    return [...previous];
  const execution: WorkerExecution = {
    ...old,
    issueId: entry.issueId,
    workflowRunId: entry.workflowRunId,
    ...(entry.executionId ? { executionId: entry.executionId } : {}),
    ...(entry.role ? { role: entry.role } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    state,
    stateAt: old?.state === state ? old.stateAt : entry.at,
    updatedAt: entry.at,
    note: entry.summary,
    queuePosition: state === "queued" ? entry.queuePosition : undefined,
    ...(state === "working" ? { lastActivityAt: entry.at } : {}),
    ...(state === "working" && meaningfulReport(entry)
      ? { latestReport: entry }
      : {}),
  };
  const remaining = previous.filter(
    (e) =>
      !matches(e) &&
      !(
        entry.executionId &&
        !e.executionId &&
        e.issueId === entry.issueId &&
        e.workflowRunId === entry.workflowRunId &&
        e.role === entry.role
      ),
  );
  return [...remaining, execution].slice(-EXECUTION_CAP);
}

/** A run as far as execution lookup cares: the retained executions, with the
 * activity log as the fallback for coordinators that predate them. The
 * board's RunSummary has no log at all, which is fine — the server always
 * fills `executions`. */
export type RunExecutions = Pick<RunStatus, "executions"> & {
  activity?: readonly RunActivityEntry[];
};

export function executionForTask(
  run: RunExecutions | null | undefined,
  issueId: string,
  workflowRunId: string | undefined,
  executionId?: string,
  phase?: string | null,
): WorkerExecution | undefined {
  if (!run || !workflowRunId) return undefined;
  const executions =
    run.executions ??
    (run.activity ?? []).reduce<WorkerExecution[]>(
      (all, entry) => retainExecution(all, entry),
      [],
    );
  const candidates = executions.filter(
    (e) =>
      e.issueId === issueId &&
      e.workflowRunId === workflowRunId &&
      (phase !== "reviewing" || e.role === "reviewer"),
  );
  // During judgment the persisted execution id still identifies the author
  // whose result is under review. Reviewer requests have their own ids.
  if (executionId && phase !== "reviewing")
    return candidates.find((e) => e.executionId === executionId);
  return candidates.reduce<WorkerExecution | undefined>(
    (latest, e) =>
      !latest || Date.parse(e.updatedAt) >= Date.parse(latest.updatedAt)
        ? e
        : latest,
    undefined,
  );
}

export function executionForIssue(
  run: RunExecutions | null | undefined,
  issue: Issue,
) {
  const id = issue.metadata.workgraph_active_execution_id;
  return executionForTask(
    run,
    issue.id,
    issueRunId(issue),
    typeof id === "string" && id ? id : undefined,
    issue.phase,
  );
}

export interface ExecutionView {
  state: WorkerExecutionState | "quiet" | "unknown";
  label: string;
  detail: string;
  since?: string;
  tone: "muted" | "success" | "warning" | "danger";
}

export function executionView(
  execution: WorkerExecution | undefined,
  now: number,
  context: {
    expiresAt?: string;
    active: boolean;
    coordinator?: Pick<
      RunStatus,
      "state" | "startedAt" | "error" | "activityConnected"
    > | null;
  },
): ExecutionView {
  const coordinator = context.coordinator;
  if (
    context.active &&
    (!execution || !TERMINAL.has(execution.state)) &&
    context.expiresAt &&
    Date.parse(context.expiresAt) <= now
  )
    return {
      state: "interrupted",
      label: "Interrupted",
      detail:
        "Worker reservation expired. A live coordinator can recover this task.",
      since: context.expiresAt,
      tone: "danger",
    };
  if (
    execution &&
    context.active &&
    coordinator?.startedAt &&
    ["stopped", "exited", "failed-to-start"].includes(coordinator.state) &&
    !TERMINAL.has(execution.state)
  )
    return {
      state: "interrupted",
      label: "Interrupted",
      detail:
        coordinator.error ||
        "The coordinator stopped before this execution finished. The reservation may remain until it expires.",
      tone: "danger",
    };
  if (!execution)
    return {
      state: "unknown",
      label: "Status unavailable",
      detail: coordinator?.activityConnected
        ? "No execution report is available for this attempt. A live reservation alone does not confirm progress."
        : "Worker telemetry is unavailable. Check recorded activity for the latest milestone.",
      tone: "muted",
    };
  const since = execution.lastActivityAt ?? execution.stateAt;
  if (
    execution.state === "starting" &&
    now - Date.parse(execution.stateAt) >= QUIET_AFTER_MS
  )
    return {
      state: "quiet",
      label: "Quiet",
      detail:
        "The executor began launching this worker, but no worker activity has arrived for at least 90 seconds. Progress is unconfirmed.",
      since: execution.stateAt,
      tone: "warning",
    };
  if (execution.state === "working")
    return now - Date.parse(since) >= QUIET_AFTER_MS
      ? {
          state: "quiet",
          label: "Quiet",
          detail:
            "No worker activity for at least 90 seconds. It may be waiting on the model or a command; progress is unconfirmed.",
          since,
          tone: "warning",
        }
      : {
          state: "working",
          label: "Working",
          detail: "Recent worker activity observed.",
          since,
          tone: "success",
        };
  const states: Record<
    Exclude<WorkerExecutionState, "working">,
    Omit<ExecutionView, "state" | "since">
  > = {
    requested: {
      label: "Requested",
      detail: "Waiting for the executor to accept this task.",
      tone: "muted",
    },
    accepted: {
      label: "Awaiting activity",
      detail:
        "Accepted by the executor. This observer cannot tell whether it is queued or starting; no worker activity has been confirmed.",
      tone: "muted",
    },
    queued: {
      label: "Queued",
      detail: `Waiting for an executor slot${execution.queuePosition ? ` · position ${execution.queuePosition}` : ""}. The worker has not started.`,
      tone: "muted",
    },
    starting: {
      label: "Starting",
      detail:
        "The executor has a slot and is launching the worker. Waiting for its first activity.",
      tone: "muted",
    },
    finished: { label: "Step ended", detail: execution.note, tone: "muted" },
    succeeded: {
      label: "Step finished",
      detail: execution.note,
      tone: "success",
    },
    failed: { label: "Failed", detail: execution.note, tone: "danger" },
    interrupted: {
      label: "Interrupted",
      detail: execution.note,
      tone: "danger",
    },
  };
  return {
    state: execution.state,
    ...states[execution.state],
    since: execution.stateAt,
  };
}
