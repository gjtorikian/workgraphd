import { describe, expect, it } from "vitest";
import type { RunActivityEntry, WorkerExecution } from "./types.ts";
import {
  executionForTask,
  executionView,
  retainExecution,
} from "./execution.ts";

const at = (seconds: number) =>
  new Date(Date.UTC(2026, 8, 10, 15) + seconds * 1000).toISOString();
const entry = (
  seconds: number,
  overrides: Partial<RunActivityEntry> = {},
): RunActivityEntry => ({
  at: at(seconds),
  kind: "tool",
  summary: "tool: read (4 calls)",
  role: "planner",
  issueId: "task",
  workflowRunId: "run",
  executionId: "exec",
  ...overrides,
});
const view = (snapshot: WorkerExecution | undefined, seconds: number) =>
  executionView(snapshot, Date.parse(at(seconds)), { active: true });

describe("worker execution evidence", () => {
  it("distinguishes queue acceptance, launching, observed work, and silence without using reservation renewal", () => {
    let snapshots = retainExecution(
      [],
      entry(0, {
        kind: "lifecycle",
        executionState: "queued",
        queuePosition: 2,
        summary: "Queued",
      }),
    );
    expect(view(snapshots[0], 600)).toMatchObject({
      state: "queued",
      detail: expect.stringContaining("position 2"),
    });
    snapshots = retainExecution(
      snapshots,
      entry(601, { kind: "lifecycle", executionState: "starting" }),
    );
    expect(view(snapshots[0], 602).state).toBe("starting");
    snapshots = retainExecution(
      snapshots,
      entry(603, { executionState: "working" }),
    );
    expect(view(snapshots[0], 610).state).toBe("working");
    expect(view(snapshots[0], 693).state).toBe("quiet");
    expect(
      executionView(snapshots[0], Date.parse(at(700)), {
        active: true,
        expiresAt: at(2000),
      }).state,
    ).toBe("quiet");
  });
  it("never calls an old observer's 'started' receipt working or assumes it was queued", () => {
    const snapshots = retainExecution(
      [],
      entry(0, {
        kind: "lifecycle",
        summary: "Revision started",
        role: "revision",
      }),
    );
    expect(view(snapshots[0], 20)).toMatchObject({
      state: "accepted",
      label: "Awaiting activity",
    });
    expect(view(undefined, 20).state).toBe("unknown");
  });
  it("preserves the useful action while recording later worker activity separately", () => {
    let snapshots = retainExecution([], entry(0));
    snapshots = retainExecution(snapshots, entry(5, { summary: "progress" }));
    expect(snapshots[0]).toMatchObject({
      lastActivityAt: at(5),
      latestReport: { at: at(0), summary: "tool: read (4 calls)" },
    });
  });
  it("does not rewind work on late queue events or resurrect a failed/cancelled execution", () => {
    let snapshots = retainExecution([], entry(10));
    snapshots = retainExecution(
      snapshots,
      entry(20, { executionState: "queued" }),
    );
    expect(snapshots[0]?.state).toBe("working");
    snapshots = retainExecution(
      snapshots,
      entry(30, {
        kind: "lifecycle",
        executionState: "failed",
        summary: "Provider rejected the request",
      }),
    );
    snapshots = retainExecution(snapshots, entry(40));
    expect(view(snapshots[0], 50)).toMatchObject({
      state: "failed",
      detail: "Provider rejected the request",
    });
  });
  it("keeps different executions and attempts separate even when an old attempt reports late", () => {
    let snapshots = retainExecution([], entry(20));
    snapshots = retainExecution(
      snapshots,
      entry(30, { executionId: "next", executionState: "queued" }),
    );
    snapshots = retainExecution(
      snapshots,
      entry(40, { executionId: "old", workflowRunId: "previous" }),
    );
    const run = { activity: [], executions: snapshots };
    expect(executionForTask(run, "task", "run", "next")?.state).toBe("queued");
    expect(executionForTask(run, "task", "run", "missing")).toBeUndefined();
    expect(executionForTask(run, "task", undefined)).toBeUndefined();
  });
  it("finds the current reviewer when judgment metadata still points to the author", () => {
    let snapshots = retainExecution(
      [],
      entry(0, {
        role: "implementer",
        executionId: "author",
        executionState: "succeeded",
      }),
    );
    const current = () => ({ activity: [], executions: snapshots });
    expect(
      executionForTask(current(), "task", "run", "author", "reviewing"),
    ).toBeUndefined();
    snapshots = retainExecution(
      snapshots,
      entry(10, {
        role: "reviewer",
        executionId: "review",
        executionState: "queued",
      }),
    );
    snapshots = retainExecution(
      snapshots,
      entry(20, {
        role: "reviewer",
        executionId: "previous-review",
        workflowRunId: "previous",
      }),
    );
    expect(
      executionForTask(current(), "task", "run", "author", "reviewing"),
    ).toMatchObject({
      executionId: "review",
      state: "queued",
    });
    expect(
      executionForTask(current(), "task", "run", "author", "implementing")
        ?.executionId,
    ).toBe("author");
  });
  it("keeps the final outcome when a completed worker's reservation expires", () => {
    for (const state of ["succeeded", "failed", "finished"] as const) {
      const [execution] = retainExecution(
        [],
        entry(0, { kind: "lifecycle", executionState: state }),
      );
      expect(
        executionView(execution, Date.parse(at(10)), {
          active: true,
          expiresAt: at(5),
          coordinator: { state: "stopped", startedAt: at(0), error: null },
        }).state,
      ).toBe(state);
    }
  });
  it("marks expired reservations and a known stopped coordinator as interrupted", () => {
    const execution = retainExecution([], entry(0))[0];
    expect(
      executionView(execution, Date.parse(at(10)), {
        active: true,
        expiresAt: at(5),
      }).state,
    ).toBe("interrupted");
    expect(
      executionView(execution, Date.parse(at(10)), {
        active: true,
        expiresAt: at(500),
        coordinator: { state: "stopped", startedAt: at(0), error: null },
      }).state,
    ).toBe("interrupted");
    expect(
      executionView(undefined, Date.parse(at(10)), {
        active: true,
        coordinator: { state: "stopped", startedAt: null, error: null },
      }).state,
    ).toBe("unknown");
  });
  it("retains a quiet execution despite hundreds of reports from another worker", () => {
    let snapshots = retainExecution([], entry(0));
    for (let i = 1; i < 600; i++)
      snapshots = retainExecution(
        snapshots,
        entry(i, { issueId: "busy", executionId: "busy-exec" }),
      );
    expect(
      executionForTask(
        { activity: [], executions: snapshots },
        "task",
        "run",
        "exec",
      )?.lastActivityAt,
    ).toBe(at(0));
    expect(snapshots).toHaveLength(2);
  });
});
