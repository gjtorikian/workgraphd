import type { RunActivityEntry } from "./types.ts";

/** Dashboard-owned Pi status channel. Core workgraph knows nothing about it. */
export const ACTIVITY_STATUS_KEY = "pi-workgraph-ui:activity:v1";

export const ROLE_LABELS: Record<string, string> = {
  planner: "Planning",
  implementer: "Implementation",
  reviewer: "Review",
  revision: "Revision",
  verifier: "Verification",
  finalizer: "Delivery",
};

export function activityLinks(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const links = new Set<string>();
  for (const value of values.slice(0, 30)) {
    if (typeof value !== "string" || value.length > 2000) continue;
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password)
        links.add(url.href);
    } catch {
      /* Local artifact paths are not web links. */
    }
  }
  return [...links].slice(0, 4);
}

/** Decode only our own fire-and-forget setStatus frames. Other Pi UI
 * requests, prompts, and malformed/oversized payloads stay outside the feed. */
export function activityPacket(
  event: Record<string, unknown>,
): { connected: true } | { entry: RunActivityEntry } | null {
  if (
    event.type !== "extension_ui_request" ||
    event.method !== "setStatus" ||
    event.statusKey !== ACTIVITY_STATUS_KEY ||
    typeof event.statusText !== "string" ||
    event.statusText.length > 12000
  )
    return null;
  try {
    const value = JSON.parse(event.statusText);
    if (value?.connected === true) return { connected: true };
    if (
      !value ||
      typeof value.summary !== "string" ||
      !value.summary.trim() ||
      !["turn", "tool", "message", "lifecycle"].includes(value.kind) ||
      typeof value.at !== "string" ||
      !Number.isFinite(Date.parse(value.at))
    )
      return null;
    const entry: RunActivityEntry = {
      at: value.at,
      kind: value.kind,
      summary: value.summary.slice(0, 600),
    };
    for (const key of [
      "issueId",
      "workflowRunId",
      "executionId",
      "role",
      "model",
    ] as const) {
      if (typeof value[key] === "string") entry[key] = value[key].slice(0, 200);
    }
    if (
      [
        "requested",
        "accepted",
        "queued",
        "starting",
        "working",
        "succeeded",
        "failed",
        "interrupted",
        "finished",
      ].includes(value.executionState)
    )
      entry.executionState = value.executionState;
    if (Number.isSafeInteger(value.queuePosition) && value.queuePosition > 0)
      entry.queuePosition = value.queuePosition;
    if (Number.isSafeInteger(value.leaseEpoch) && value.leaseEpoch >= 0)
      entry.leaseEpoch = value.leaseEpoch;
    if (typeof value.requestId === "string")
      entry.requestId = value.requestId.slice(0, 200);
    const links = activityLinks(value.links);
    if (links.length) entry.links = links;
    return { entry };
  } catch {
    return null;
  }
}

/** Selected recognizable outcomes, not arbitrary source files, shell
 * arguments, credentials, or raw tool logs. All are advisory worker reports. */
export function outputMilestones(
  output: unknown,
): Array<{ summary: string; links?: string[] }> {
  if (!Array.isArray(output)) return [];
  const milestones: Array<{ summary: string; links?: string[] }> = [];
  for (const raw of output.slice(-10)) {
    if (typeof raw !== "string") continue;
    const line = raw.trim();
    if (
      /^(?:BUILD (?:SUCCESSFUL|FAILED)\b|Command (?:timed out after|exited with code)\b|Tests: \d|Test (?:Files|Suites)\s+\d|Tests\s+\d)/.test(
        line,
      )
    ) {
      milestones.push({ summary: line.slice(0, 300) });
    }
    const commit = /^\[[^\]\n]+ ([0-9a-f]{7,40})\] /i.exec(line);
    if (commit) milestones.push({ summary: `Commit created: ${commit[1]}` });
    const push = /^\* \[new branch\]\s+\S+\s+->\s+(\S+)$/.exec(line);
    if (push) milestones.push({ summary: `Branch pushed: ${push[1]}` });
    const links = /^https:\/\/\S+$/.test(line) ? activityLinks([line]) : [];
    if (links.length)
      milestones.push({ summary: "Worker reported a link", links });
  }
  return milestones;
}
