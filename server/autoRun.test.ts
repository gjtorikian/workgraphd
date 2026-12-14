import { describe, expect, it, vi } from "vitest";
import type { Issue, RunState, RunStatus } from "../shared/types.ts";
import {
  createAutoRun,
  IDLE_STOP_MS,
  RELAUNCH_GAP_MS,
  wantsCoordinator,
} from "./autoRun.ts";

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "wg-1",
    title: "t",
    status: "open",
    priority: 2,
    issueType: "task",
    assignee: null,
    description: null,
    acceptance: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    closedAt: null,
    dependencyCount: 0,
    dependentCount: 0,
    phase: "ready",
    legacy: false,
    riskTier: null,
    workflowClass: null,
    lease: null,
    metadata: {},
    ...overrides,
  };
}

/** A run manager whose state the test flips by hand. */
function harness() {
  let clock = 0;
  let state: RunState = "stopped";
  let issues: Issue[] = [];
  const launch = vi.fn(async (): Promise<RunStatus> => {
    state = "running";
    return status();
  });
  const stop = vi.fn(async (): Promise<RunStatus> => {
    state = "stopped";
    return status();
  });
  const status = (): RunStatus => ({
    projectId: "p1",
    state,
    startedAt: null,
    exitCode: null,
    error: null,
    activity: [],
  });
  const auto = createAutoRun({
    registry: { list: () => [{ id: "p1" }] },
    issuesFor: () => issues,
    runs: { launch, stop, status },
    now: () => clock,
  });
  return {
    auto,
    launch,
    stop,
    set: (next: Issue[]) => (issues = next),
    die: () => (state = "exited"),
    tick: (ms: number) => {
      clock += ms;
      auto.evaluate("p1");
    },
  };
}

describe("wantsCoordinator", () => {
  it("counts claimable and in-flight lifecycle work only", () => {
    expect(wantsCoordinator([issue()])).toBe(true);
    expect(wantsCoordinator([issue({ phase: "implementing" })])).toBe(true);
    expect(wantsCoordinator([issue({ phase: "reviewing" })])).toBe(true);
    expect(wantsCoordinator([issue({ phase: "draft" })])).toBe(false);
    expect(wantsCoordinator([issue({ phase: "accepted" })])).toBe(false);
    expect(wantsCoordinator([issue({ status: "closed" })])).toBe(false);
    // Review-queue PR imports and legacy rows: no phase.
    expect(wantsCoordinator([issue({ phase: null, legacy: true })])).toBe(
      false,
    );
    expect(
      wantsCoordinator([issue({ metadata: { workgraph_halted: true } })]),
    ).toBe(false);
    expect(
      wantsCoordinator([
        issue({ metadata: { workgraph_decision_pending: "true" } }),
      ]),
    ).toBe(false);
  });
});

describe("createAutoRun", () => {
  it("launches once when work appears and stops after the idle window", () => {
    const h = harness();
    h.tick(0);
    expect(h.launch).not.toHaveBeenCalled();

    h.set([issue()]);
    h.tick(1);
    h.tick(1);
    expect(h.launch).toHaveBeenCalledTimes(1);

    h.set([issue({ status: "closed" })]);
    h.tick(0); // first idle observation starts the clock
    h.tick(IDLE_STOP_MS - 1);
    expect(h.stop).not.toHaveBeenCalled();
    h.tick(1);
    expect(h.stop).toHaveBeenCalledTimes(1);
  });

  it("resets the idle clock when work returns", () => {
    const h = harness();
    h.set([issue()]);
    h.tick(0);
    h.set([]);
    h.tick(IDLE_STOP_MS / 2);
    h.set([issue()]);
    h.tick(IDLE_STOP_MS / 2);
    h.set([]);
    h.tick(IDLE_STOP_MS / 2);
    expect(h.stop).not.toHaveBeenCalled();
  });

  it("spaces relaunches after the run dies", () => {
    const h = harness();
    h.set([issue()]);
    h.tick(0);
    h.die();
    h.tick(RELAUNCH_GAP_MS - 1);
    expect(h.launch).toHaveBeenCalledTimes(1);
    h.tick(1);
    expect(h.launch).toHaveBeenCalledTimes(2);
  });

  it("a human Stop parks auto-launch until a human Launch", async () => {
    const h = harness();
    h.set([issue()]);
    h.tick(0);
    await h.auto.manualStop("p1");
    expect(h.auto.status("p1").autoPaused).toBe(true);
    h.tick(RELAUNCH_GAP_MS * 2);
    expect(h.launch).toHaveBeenCalledTimes(1);

    await h.auto.manualLaunch("p1");
    expect(h.auto.status("p1").autoPaused).toBe(false);
    h.die();
    h.tick(RELAUNCH_GAP_MS);
    expect(h.launch).toHaveBeenCalledTimes(3);
  });
});
