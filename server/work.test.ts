import { describe, expect, it } from "vitest";
import { emptyColumnCounts } from "../shared/columns.ts";
import type { Issue, ProjectSummary, RunStatus } from "../shared/types.ts";
import { collectWork } from "./work.ts";

const NOW = Date.parse("2026-11-19T12:00:00Z");

function project(id: string): ProjectSummary {
  return {
    id,
    name: id.toUpperCase(),
    path: `/repos/${id}`,
    error: null,
    hasStore: true,
    counts: { total: 0, byColumn: emptyColumnCounts() },
    activeAgents: 0,
    refreshedAt: null,
  };
}

function issue(id: string, patch: Partial<Issue> = {}): Issue {
  return {
    id,
    title: id,
    status: "open",
    priority: 2,
    issueType: "task",
    assignee: null,
    description: null,
    acceptance: null,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    closedAt: null,
    dependencyCount: 0,
    dependentCount: 0,
    phase: null,
    legacy: true,
    riskTier: null,
    workflowClass: null,
    lease: null,
    metadata: {},
    ...patch,
  };
}

function run(projectId: string, patch: Partial<RunStatus> = {}): RunStatus {
  return {
    projectId,
    state: "stopped",
    startedAt: null,
    exitCode: null,
    error: null,
    activity: [],
    ...patch,
  };
}

describe("collectWork", () => {
  it("tags every issue with the repo it lives in", () => {
    const snapshot = collectWork(
      {
        projects: [project("a"), project("b")],
        issuesFor: (id) => [issue(`${id}-1`)],
        runFor: (id) => run(id),
      },
      NOW,
    );
    expect(
      snapshot.issues.map((i) => [i.id, i.projectId, i.projectName]),
    ).toEqual([
      ["a-1", "a", "A"],
      ["b-1", "b", "B"],
    ]);
  });

  it("recomputes lease liveness against now, not the cached flag", () => {
    const lapsed = issue("x", {
      lease: {
        holder: "worker",
        epoch: 1,
        expiresAt: new Date(NOW - 1_000).toISOString(),
        live: true,
      },
    });
    const snapshot = collectWork(
      {
        projects: [project("a")],
        issuesFor: () => [lapsed],
        runFor: (id) => run(id),
      },
      NOW,
    );
    expect(snapshot.issues[0]?.lease?.live).toBe(false);
  });

  it("carries run state without the activity log", () => {
    const snapshot = collectWork(
      {
        projects: [project("a")],
        issuesFor: () => [],
        runFor: (id) =>
          run(id, {
            state: "running",
            startedAt: "2026-11-19T11:00:00Z",
            activity: [{ at: "x", kind: "turn", summary: "turn ended" }],
          }),
      },
      NOW,
    );
    expect(snapshot.runs).toEqual([
      {
        projectId: "a",
        state: "running",
        startedAt: "2026-11-19T11:00:00Z",
        exitCode: null,
        error: null,
        coordinatorInputs: [],
      },
    ]);
  });

  // Coordinators that predate input tracking only show a stuck question in
  // their log, so it has to be read out before the log is dropped.
  it("keeps a legacy coordinator's pending question when it drops the log", () => {
    const snapshot = collectWork(
      {
        projects: [project("a")],
        issuesFor: () => [],
        runFor: (id) =>
          run(id, {
            state: "running",
            activity: [
              {
                at: "2026-11-19T11:30:00Z",
                kind: "tool",
                summary: "tool: ask_user_question",
              },
            ],
          }),
      },
      NOW,
    );
    expect(snapshot.runs[0]?.coordinatorInputs).toEqual([
      {
        toolCallId: "legacy:2026-11-19T11:30:00Z",
        startedAt: "2026-11-19T11:30:00Z",
        questions: [],
        previewOnly: true,
      },
    ]);
  });
});
