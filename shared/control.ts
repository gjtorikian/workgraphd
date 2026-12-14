export const ISSUE_HALT_EVENT = "workgraph:ui:issue-halted";
export const HALT_COMMAND = "workgraph-ui-halt";
export const CONTROL_STATUS_KEY = "pi-workgraph-ui-control";
export function isHalted(issue: {
  metadata: Record<string, unknown>;
}): boolean {
  return (
    issue.metadata.workgraph_halted === true ||
    issue.metadata.workgraph_halted === "true"
  );
}
export function haltUnconfirmed(issue: {
  metadata: Record<string, unknown>;
}): boolean {
  return (
    issue.metadata.workgraph_halt_unconfirmed === true ||
    issue.metadata.workgraph_halt_unconfirmed === "true"
  );
}
export interface HaltCommand {
  requestId: string;
  issueId: string;
  leaseEpoch: number;
  workflowRunId?: string;
}
export interface ControlReply {
  requestId: string;
  warning: string | null;
}
export function controlPacket(
  event: Record<string, unknown>,
): { connected: true } | ControlReply | null {
  if (
    event.type !== "extension_ui_request" ||
    event.method !== "setStatus" ||
    event.statusKey !== CONTROL_STATUS_KEY ||
    typeof event.statusText !== "string" ||
    event.statusText.length > 4000
  )
    return null;
  try {
    const value = JSON.parse(event.statusText);
    if (value?.connected === true) return { connected: true };
    if (
      typeof value?.requestId !== "string" ||
      !(value.warning === null || typeof value.warning === "string")
    )
      return null;
    return { requestId: value.requestId, warning: value.warning };
  } catch {
    return null;
  }
}
