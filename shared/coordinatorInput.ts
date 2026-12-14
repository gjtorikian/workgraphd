import type { CoordinatorInput, RunStatus } from "./types.ts";

/** Only the public question fields are retained; arbitrary tool arguments and
 * assistant reasoning never enter this state. */
export function coordinatorQuestion(
  event: Record<string, unknown>,
  at: string,
): CoordinatorInput | null {
  if (
    event.type !== "tool_execution_start" ||
    event.toolName !== "ask_user_question" ||
    typeof event.toolCallId !== "string" ||
    !event.toolCallId ||
    event.toolCallId.length > 500
  )
    return null;
  const args =
    event.args && typeof event.args === "object"
      ? (event.args as Record<string, unknown>)
      : {};
  const questions: CoordinatorInput["questions"] = [];
  for (const raw of Array.isArray(args.questions)
    ? args.questions.slice(0, 8)
    : []) {
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.question !== "string" ||
      !raw.question.trim()
    )
      continue;
    const options: CoordinatorInput["questions"][number]["options"] = [];
    for (const option of Array.isArray(raw.options)
      ? raw.options.slice(0, 12)
      : []) {
      if (!option || typeof option.label !== "string") continue;
      options.push({
        label: option.label.slice(0, 500),
        ...(typeof option.description === "string"
          ? { description: option.description.slice(0, 2000) }
          : {}),
      });
    }
    questions.push({ question: raw.question.trim().slice(0, 8000), options });
  }
  return { toolCallId: event.toolCallId, startedAt: at, questions };
}

/** A tool completion only clears its own question. Worker cancellation and
 * unrelated traffic do not prove that a coordinator prompt was answered. */
export function updateCoordinatorInputs(
  current: CoordinatorInput[],
  event: unknown,
  at: string,
): CoordinatorInput[] {
  if (!event || typeof event !== "object" || Array.isArray(event))
    return current;
  const value = event as Record<string, unknown>;
  if (value.type === "agent_end") return current.length ? [] : current;
  if (value.type === "tool_execution_end") {
    const remaining = current.filter(
      (input) => input.toolCallId !== value.toolCallId,
    );
    return remaining.length === current.length ? current : remaining;
  }
  const input = coordinatorQuestion(value, at);
  if (
    !input ||
    current.some((pending) => pending.toolCallId === input.toolCallId)
  )
    return current;
  return [...current, input];
}

/** The running process and its ability to claim work are separate facts.
 * Keep a compatibility signal for coordinators already running before input
 * tracking was added. Worker reports cannot clear a parent question. */
export function coordinatorInputs(
  status: Pick<RunStatus, "state" | "activity" | "coordinatorInputs">,
): CoordinatorInput[] {
  if (status.state !== "running") return [];
  if (status.coordinatorInputs !== undefined) return status.coordinatorInputs;
  for (const entry of [...status.activity].reverse()) {
    if (entry.issueId || entry.role || entry.workflowRunId) continue;
    if (
      entry.summary === "agent ended" ||
      entry.summary === "turn ended" ||
      entry.summary === "turn started"
    )
      return [];
    if (
      entry.kind === "tool" &&
      /^tool: ask_user_question(?: \(|$)/.test(entry.summary)
    ) {
      return [
        {
          toolCallId: `legacy:${entry.at}`,
          startedAt: entry.at,
          questions: [],
          previewOnly: true,
        },
      ];
    }
  }
  return [];
}

export function inputWaitDuration(at: string, now: number): string {
  const elapsed = Math.max(0, now - Date.parse(at));
  if (!Number.isFinite(elapsed) || elapsed < 60_000)
    return "less than a minute";
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}
