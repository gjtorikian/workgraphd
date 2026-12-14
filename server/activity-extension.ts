/** Loaded only by dashboard coordinator launches. Observes workgraph's
 * public events and forwards a digest through Pi's native RPC setStatus.
 * It never prompts a model or changes execution/lifecycle state. */
import {
  ACTIVITY_STATUS_KEY,
  activityLinks,
  outputMilestones,
  ROLE_LABELS,
} from "../shared/activity.ts";
import type { RunActivityEntry } from "../shared/types.ts";

// Structural types keep the dashboard independent of a particular Pi SDK
// installation. Pi supplies these interfaces when loading the extension.
interface Context {
  ui: { setStatus(key: string, text: string | undefined): void };
}
interface Pi {
  events: {
    on(name: string, handler: (data: unknown) => void): (() => void) | void;
  };
  on(
    name: "session_start" | "session_shutdown",
    handler: (event: unknown, ctx: Context) => void,
  ): void;
}
type Identity = Pick<
  RunActivityEntry,
  "issueId" | "workflowRunId" | "executionId" | "role" | "model"
>;
const record = (data: unknown): Record<string, unknown> | null =>
  data !== null && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : null;
const str = (data: unknown): string | undefined =>
  typeof data === "string" ? data.slice(0, 600) : undefined;

export default function activityExtension(pi: Pi): void {
  let context: Context | undefined;
  const requests = new Map<string, Identity>();
  const executions = new Map<string, Identity>();
  const seen = new Map<string, string>();
  const milestones = new Map<string, Set<string>>();
  const subscriptions: Array<() => void> = [];
  const remember = <T>(map: Map<string, T>, key: string, value: T) => {
    map.set(key, value);
    if (map.size > 128) map.delete(map.keys().next().value!);
  };
  function send(value: object): void {
    try {
      context?.ui.setStatus(ACTIVITY_STATUS_KEY, JSON.stringify(value));
    } catch {
      /* A disconnected observer must never break a workflow. */
    }
  }
  function emit(
    data: Record<string, unknown>,
    identity: Identity,
    kind: RunActivityEntry["kind"],
    summary: string,
    links: string[] = [],
    execution: Pick<RunActivityEntry, "executionState" | "queuePosition"> = {},
  ): void {
    const at = str(data.occurredAt);
    send({
      at: at && Number.isFinite(Date.parse(at)) ? at : new Date().toISOString(),
      ...identity,
      ...(Number.isSafeInteger(data.leaseEpoch)
        ? { leaseEpoch: data.leaseEpoch }
        : {}),
      ...(data.inReplyTo
        ? { requestId: data.inReplyTo }
        : execution.executionState === "requested"
          ? { requestId: data.messageId }
          : {}),
      ...execution,
      kind,
      summary: summary.slice(0, 600),
      ...(links.length ? { links } : {}),
    });
  }
  function observe(
    channel: string,
    handler: (data: Record<string, unknown>) => void,
  ): void {
    const off = pi.events.on(`workgraph:v1:${channel}`, (raw) => {
      const data = record(raw);
      if (!data || data.protocolVersion !== 1) return;
      try {
        handler(data);
      } catch {
        /* Malformed telemetry is non-fatal. */
      }
    });
    if (typeof off === "function") subscriptions.push(off);
  }
  function identity(data: Record<string, unknown>): Identity {
    const executionId = str(data.executionId);
    return {
      ...(executionId ? executions.get(executionId) : undefined),
      issueId: str(data.issueId),
      workflowRunId: str(data.workflowRunId),
      ...(executionId ? { executionId } : {}),
    };
  }

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    send({ connected: true });
  });
  pi.on("session_shutdown", () => {
    context = undefined;
    for (const off of subscriptions) off();
    requests.clear();
    executions.clear();
    seen.clear();
    milestones.clear();
  });
  const removeObserver = pi.events.on("workgraph:observer:child", (event) => {
    try {
      const text = JSON.stringify(event);
      if (text.length < 32000) context?.ui.setStatus("workgraphd:child", text);
    } catch {
      /* Advisory only. */
    }
  });
  if (removeObserver) subscriptions.push(removeObserver);
  observe("run:request", (data) => {
    const requestId = str(data.messageId);
    const role = str(data.role);
    if (!requestId || !role) return;
    const id: Identity = {
      issueId: str(record(data.issue)?.id),
      workflowRunId: str(data.workflowRunId),
      role,
    };
    remember(requests, requestId, id);
    emit(data, id, "lifecycle", `${ROLE_LABELS[role] ?? role} requested`, [], {
      executionState: "requested",
    });
  });
  observe("run:accepted", (data) => {
    const requestId = str(data.inReplyTo);
    const executionId = str(data.executionId);
    if (!requestId || !executionId) return;
    const id = { ...requests.get(requestId), ...identity(data) };
    requests.delete(requestId);
    remember(executions, executionId, id);
    const state =
      data.executionState === "queued"
        ? "queued"
        : data.executionState === "starting"
          ? "starting"
          : "accepted";
    emit(
      data,
      id,
      "lifecycle",
      `${ROLE_LABELS[id.role ?? ""] ?? "Worker"} ${state}`,
      [],
      {
        executionState: state,
        ...(state === "queued" && typeof data.queuePosition === "number"
          ? { queuePosition: data.queuePosition }
          : {}),
      },
    );
  });
  observe("run:progress", (data) => {
    const id = {
      ...identity(data),
      ...(str(data.role) ? { role: str(data.role) } : {}),
      ...(str(data.model) ? { model: str(data.model) } : {}),
    };
    if (!id.executionId || !id.issueId) return;
    remember(executions, id.executionId, id);
    const summary = str(data.note) || "Worker reported progress";
    const state =
      data.executionState === "queued" || data.executionState === "starting"
        ? data.executionState
        : "working";
    const signature = JSON.stringify([
      id.model,
      summary,
      state,
      data.queuePosition,
      data.output,
    ]);
    if (seen.get(id.executionId) !== signature) {
      remember(seen, id.executionId, signature);
      emit(data, id, state === "working" ? "tool" : "lifecycle", summary, [], {
        executionState: state,
        ...(state === "queued" && typeof data.queuePosition === "number"
          ? { queuePosition: data.queuePosition }
          : {}),
      });
    }
    const reported = milestones.get(id.executionId) ?? new Set<string>();
    for (const milestone of outputMilestones(data.output)) {
      const key = JSON.stringify(milestone);
      if (reported.has(key)) continue;
      reported.add(key);
      if (reported.size > 100) reported.delete(reported.values().next().value!);
      emit(data, id, "message", milestone.summary, milestone.links, {
        executionState: "working",
      });
    }
    remember(milestones, id.executionId, reported);
  });
  observe("run:completed", (data) => {
    const decision = str(data.decisionQuestion);
    const id = identity(data);
    const model = str(record(data.provenance)?.model);
    if (model) id.model = model;
    const result = record(data.finalization);
    const summary =
      str(result?.summary) ||
      (Array.isArray(data.evidence) ? str(data.evidence[0]) : undefined);
    const outcome = str(result?.outcome) ?? str(data.outcome) ?? "unknown";
    emit(
      data,
      id,
      "lifecycle",
      decision
        ? `Needs your decision: ${decision}`
        : `${ROLE_LABELS[id.role ?? ""] ?? "Worker"} worker finished: ${str(result?.outcome) ?? str(data.outcome) ?? "unknown"}${summary ? ` — ${summary}` : ""}`,
      activityLinks([
        ...(Array.isArray(data.artifacts) ? data.artifacts : []),
        ...(Array.isArray(result?.artifacts) ? result.artifacts : []),
      ]),
      {
        executionState: decision
          ? "interrupted"
          : outcome === "success"
            ? "succeeded"
            : /^(failure|failed|blocked|error)$/.test(outcome)
              ? "failed"
              : /^(cancelled|canceled|interrupted)$/.test(outcome)
                ? "interrupted"
                : "finished",
      },
    );
    if (id.executionId) {
      executions.delete(id.executionId);
      seen.delete(id.executionId);
      milestones.delete(id.executionId);
    }
  });
  observe("run:rejected", (data) => {
    const key = str(data.inReplyTo) ?? "";
    emit(
      data,
      { ...requests.get(key), ...identity(data) },
      "lifecycle",
      `Worker could not start: ${str(data.reason) ?? "unknown reason"}`,
      [],
      { executionState: "failed" },
    );
    requests.delete(key);
  });
  observe("run:cancelled", (data) => {
    const id = identity(data);
    emit(data, id, "lifecycle", "Worker cancelled", [], {
      executionState: "interrupted",
    });
    if (id.executionId) {
      executions.delete(id.executionId);
      seen.delete(id.executionId);
      milestones.delete(id.executionId);
    }
  });
  observe("activity", (data) => {
    emit(
      data,
      identity(data),
      "lifecycle",
      [str(data.phase), str(data.summary) || str(data.note) || str(data.kind)]
        .filter(Boolean)
        .join(" · "),
    );
  });
}
