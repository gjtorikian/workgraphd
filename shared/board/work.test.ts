import { describe, expect, it } from "vitest";
import { emptyColumnCounts } from "../columns.ts";
import type {
  Issue,
  ProjectSummary,
  RunSummary,
  WorkIssue,
  WorkSnapshot,
} from "../types.ts";
import { makeIssue, makeLease } from "./fixtures.ts";
import {
  findIssue,
  isNotable,
  issueCounts,
  issueKey,
  needsLaunch,
  repoRuns,
} from "./work.ts";

const NOW = Date.parse("2026-08-19T12:00:00.000Z");

function project(id: string): ProjectSummary {
  return {
    id,
    name: id,
    path: `/repos/${id}`,
    error: null,
    hasStore: true,
    counts: { total: 0, byColumn: emptyColumnCounts() },
    activeAgents: 0,
    refreshedAt: null,
  };
}

function work(projectId: string, id: string, patch: Partial<Issue> = {}) {
  return {
    ...makeIssue({ id, ...patch }),
    projectId,
    projectName: projectId,
  } satisfies WorkIssue;
}

function run(projectId: string, patch: Partial<RunSummary> = {}): RunSummary {
  return {
    projectId,
    state: "stopped",
    startedAt: null,
    exitCode: null,
    error: null,
    ...patch,
  };
}

function snapshot(patch: Partial<WorkSnapshot>): WorkSnapshot {
  return { projects: [], issues: [], runs: [], ...patch };
}

describe("issue identity across repos", () => {
  // Id prefixes make collisions unlikely, not impossible — and a card that
  // answers to another repo's id would act on the wrong issue.
  it("tells apart two repos' issues that share an id", () => {
    const a = work("a", "wg-1");
    const b = work("b", "wg-1");
    expect(issueKey(a)).not.toBe(issueKey(b));
    expect(findIssue([a, b], { projectId: "b", issueId: "wg-1" })).toBe(b);
  });

  it("finds nothing for an issue that left the board, or no ref at all", () => {
    expect(findIssue([work("a", "wg-1")], null)).toBeNull();
    expect(
      findIssue([work("a", "wg-1")], { projectId: "a", issueId: "wg-2" }),
    ).toBeNull();
  });

  it("counts issues per repo", () => {
    const counts = issueCounts([
      work("a", "1"),
      work("a", "2"),
      work("b", "1"),
    ]);
    expect([...counts]).toEqual([
      ["a", 2],
      ["b", 1],
    ]);
  });
});

describe("repoRuns", () => {
  const ready = { phase: "ready", legacy: false } as const;

  function runsFor(issues: WorkIssue[], runs: RunSummary[]) {
    return repoRuns(
      snapshot({ projects: [project("a"), project("b")], issues, runs }),
      NOW,
    );
  }

  it("pairs each repo's coordinator with its ready work and live leases", () => {
    const [a, b] = runsFor(
      [
        work("a", "a-1", ready),
        work("a", "a-2", ready),
        work("b", "b-1", {
          phase: "implementing",
          legacy: false,
          lease: makeLease(),
        }),
      ],
      [run("a"), run("b", { state: "running" })],
    );
    expect([a?.ready, a?.liveLeases]).toEqual([2, 0]);
    expect([b?.ready, b?.liveLeases]).toEqual([0, 1]);
  });

  it("asks for a launch only when ready work has nobody to run it", () => {
    const stopped = runsFor([work("a", "a-1", ready)], [run("a"), run("b")]);
    expect(stopped.map(needsLaunch)).toEqual([true, false]);

    const running = runsFor(
      [work("a", "a-1", ready)],
      [run("a", { state: "running" }), run("b")],
    );
    expect(running.map(needsLaunch)).toEqual([false, false]);
  });

  // An agent still holds work in the repo — a pi in a terminal, or a lease
  // outliving a stopped coordinator. Launching on top of it is not the fix.
  it("does not ask for a launch while an agent holds work in the repo", () => {
    const held = runsFor(
      [
        work("a", "a-1", ready),
        work("a", "a-2", {
          phase: "implementing",
          legacy: false,
          lease: makeLease(),
        }),
      ],
      [run("a"), run("b")],
    );
    expect(needsLaunch(held[0]!)).toBe(false);
  });

  it("lists live, failed, and human-stopped coordinators, not idle ones", () => {
    const repos = repoRuns(
      snapshot({
        projects: ["live", "failed", "crashed", "paused", "clean", "idle"].map(
          project,
        ),
        runs: [
          run("live", { state: "running" }),
          run("failed", { state: "failed-to-start", error: "pi: not found" }),
          run("crashed", { state: "exited", exitCode: 1 }),
          run("paused", { autoPaused: true }),
          run("clean", { state: "exited", exitCode: 0 }),
          run("idle"),
        ],
      }),
      NOW,
    );
    expect(repos.filter(isNotable).map((repo) => repo.project.id)).toEqual([
      "live",
      "failed",
      "crashed",
      "paused",
    ]);
  });

  it("carries a coordinator's unanswered questions", () => {
    const input = { toolCallId: "q", startedAt: "x", questions: [] };
    const [a] = runsFor(
      [],
      [run("a", { state: "running", coordinatorInputs: [input] }), run("b")],
    );
    expect(a?.inputs).toEqual([input]);
  });
});
