import { describe, expect, it } from "vitest";
import type { RunStatus } from "./types.ts";
import {
  coordinatorInputs,
  coordinatorQuestion,
  inputWaitDuration,
  updateCoordinatorInputs,
} from "./coordinatorInput.ts";

const at = "2026-09-11T16:07:31Z";
const start = {
  type: "tool_execution_start",
  toolName: "ask_user_question",
  toolCallId: "question-1",
  args: {
    questions: [
      {
        question: "Should I reuse the existing pull request?",
        options: [
          {
            label: "Compare first",
            description: "Keep the current changes for comparison.",
          },
        ],
      },
      {
        question: "How should validation be completed?",
        options: [{ label: "Complete it here" }],
      },
    ],
  },
};

describe("coordinator input tracking", () => {
  it("keeps complete questions and choices, without copying arbitrary tool fields", () => {
    const input = coordinatorQuestion(
      { ...start, secret: "not question data" },
      at,
    )!;
    expect(input.questions).toEqual(start.args.questions);
    expect(input).not.toHaveProperty("secret");
    expect(coordinatorQuestion({ ...start, toolName: "bash" }, at)).toBeNull();
    expect(coordinatorQuestion({ ...start, toolCallId: "" }, at)).toBeNull();
    expect(
      coordinatorQuestion(
        { ...start, args: { questions: [null, {}, { question: 1 }] } },
        at,
      )?.questions,
    ).toEqual([]);
  });
  it("retains pending questions across unrelated tools and worker cancellation, then clears only the matching call", () => {
    const first = updateCoordinatorInputs([], start, at);
    expect(updateCoordinatorInputs(first, start, "2026-09-15T10:00:00Z")).toBe(
      first,
    );
    let pending = updateCoordinatorInputs(
      first,
      { ...start, toolCallId: "question-2" },
      at,
    );
    for (const event of [
      { type: "tool_execution_end", toolCallId: "bash-1" },
      { type: "turn_end" },
      {
        type: "extension_ui_request",
        method: "setStatus",
        statusText: "Worker cancelled",
      },
    ])
      expect(updateCoordinatorInputs(pending, event, at)).toBe(pending);
    pending = updateCoordinatorInputs(
      pending,
      { type: "tool_execution_end", toolCallId: "question-1", isError: true },
      at,
    );
    expect(pending.map((q) => q.toolCallId)).toEqual(["question-2"]);
    expect(updateCoordinatorInputs(pending, { type: "agent_end" }, at)).toEqual(
      [],
    );
  });
  it("bounds unusually large questions and choices", () => {
    const question = coordinatorQuestion(
      {
        ...start,
        args: {
          questions: [
            {
              question: "x".repeat(10000),
              options: [
                { label: "y".repeat(1000), description: "z".repeat(3000) },
              ],
            },
          ],
        },
      },
      at,
    )!;
    expect(question.questions[0]!.question).toHaveLength(8000);
    expect(question.questions[0]!.options[0]!.label).toHaveLength(500);
    expect(question.questions[0]!.options[0]!.description).toHaveLength(2000);
  });
});

describe("existing coordinators", () => {
  const status: Pick<RunStatus, "state" | "activity" | "coordinatorInputs"> = {
    state: "running",
    activity: [
      { at, kind: "turn", summary: "turn started" },
      {
        at,
        kind: "tool",
        summary:
          'tool: ask_user_question ({"questions":[{"question":"Issue 37e…)',
      },
      {
        at: "2026-09-15T16:39:14Z",
        kind: "lifecycle",
        summary: "Worker cancelled",
        issueId: "workos-php-37e",
      },
    ],
  };
  it("surfaces the old PHP hang despite newer worker events", () => {
    expect(coordinatorInputs(status)).toEqual([
      {
        toolCallId: `legacy:${at}`,
        startedAt: at,
        questions: [],
        previewOnly: true,
      },
    ]);
    expect(inputWaitDuration(at, Date.parse("2026-09-15T17:00:00Z"))).toBe(
      "4 days",
    );
  });
  it("does not infer a hang from ordinary silence, completed turns, stopped runs, or authoritative empty state", () => {
    expect(coordinatorInputs({ ...status, coordinatorInputs: [] })).toEqual([]);
    expect(coordinatorInputs({ ...status, state: "stopped" })).toEqual([]);
    expect(
      coordinatorInputs({
        state: "running",
        activity: [{ at, kind: "tool", summary: "tool: bash (test)" }],
      }),
    ).toEqual([]);
    expect(
      coordinatorInputs({
        ...status,
        activity: [
          ...status.activity,
          { at, kind: "turn", summary: "turn ended" },
        ],
      }),
    ).toEqual([]);
  });
});
