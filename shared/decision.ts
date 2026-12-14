export interface PendingDecision {
  id: string;
  question: string;
}

/** Durable request shared with the coordinator; a reply must match its ID. */
export function pendingDecision(issue: {
  metadata: Record<string, unknown>;
}): PendingDecision | null {
  const m = issue.metadata;
  if (
    m.workgraph_decision_pending !== true &&
    m.workgraph_decision_pending !== "true"
  )
    return null;
  return {
    id:
      typeof m.workgraph_decision_id === "string"
        ? m.workgraph_decision_id
        : "",
    question:
      typeof m.workgraph_decision_question === "string" &&
      m.workgraph_decision_question.trim()
        ? m.workgraph_decision_question
        : "The worker needs your instructions before continuing. Review Activity and describe how it should proceed.",
  };
}
