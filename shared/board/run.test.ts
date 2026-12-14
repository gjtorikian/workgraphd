import { describe, expect, it } from "vitest";
import type { RunState } from "../types.ts";
import { residualLeases, runAction, runBadge } from "./run.ts";

const NOW = Date.parse("2026-08-19T12:00:00.000Z");

const ALL_STATES: readonly RunState[] = [
  "starting",
  "running",
  "stopping",
  "stopped",
  "exited",
  "failed-to-start",
];

describe("runBadge", () => {
  it("maps every state to a defined label and tone", () => {
    for (const state of ALL_STATES) {
      const badge = runBadge(state, null);
      expect(badge.label.length).toBeGreaterThan(0);
      expect(badge.tone.length).toBeGreaterThan(0);
    }
  });

  it("keeps each state's tone honest about liveness", () => {
    expect(runBadge("starting", null).tone).toBe("pulse");
    expect(runBadge("running", null).tone).toBe("ok");
    expect(runBadge("stopping", null).tone).toBe("warn");
    expect(runBadge("stopped", null).tone).toBe("muted");
    expect(runBadge("failed-to-start", null).tone).toBe("err");
  });

  it("reads a clean exit as neutral and a non-zero exit as red", () => {
    expect(runBadge("exited", 0)).toEqual({ label: "exited 0", tone: "muted" });
    expect(runBadge("exited", 3)).toEqual({ label: "exited 3", tone: "err" });
  });

  it("reads a signal death (null exit code) as abnormal", () => {
    expect(runBadge("exited", null)).toEqual({ label: "exited", tone: "err" });
  });

  // A running process and its ability to claim work are separate facts.
  it("says a running coordinator is waiting when it is stuck on a question", () => {
    expect(runBadge("running", null, true)).toEqual({
      label: "waiting for input",
      tone: "warn",
    });
    expect(runBadge("stopping", null, true)).toEqual({
      label: "stopping",
      tone: "warn",
    });
  });
});

describe("runAction", () => {
  it("offers Launch only from the terminal states", () => {
    expect(runAction("stopped")).toBe("launch");
    expect(runAction("exited")).toBe("launch");
    expect(runAction("failed-to-start")).toBe("launch");
  });

  it("offers Stop while live and nothing while a stop is draining", () => {
    expect(runAction("starting")).toBe("stop");
    expect(runAction("running")).toBe("stop");
    expect(runAction("stopping")).toBe("wait");
  });
});

describe("residualLeases", () => {
  function run(
    over: Partial<{ state: RunState; startedAt: string | null }> = {},
  ): { state: RunState; startedAt: string | null } {
    return {
      state: "stopped",
      startedAt: new Date(NOW - 60_000).toISOString(),
      ...over,
    };
  }

  it("is false while the run is live", () => {
    expect(residualLeases(run({ state: "starting" }), 1)).toBe(false);
    expect(residualLeases(run({ state: "running" }), 1)).toBe(false);
    expect(residualLeases(run({ state: "stopping" }), 1)).toBe(false);
  });

  it("fires for every terminal state that still shows live leases", () => {
    expect(residualLeases(run(), 1)).toBe(true);
    expect(residualLeases(run({ state: "exited" }), 2)).toBe(true);
    expect(residualLeases(run({ state: "failed-to-start" }), 1)).toBe(true);
  });

  it("stays quiet with no live leases", () => {
    expect(residualLeases(run(), 0)).toBe(false);
  });

  it("stays quiet for the never-run default — an external coordinator owns those leases", () => {
    expect(residualLeases(run({ startedAt: null }), 1)).toBe(false);
  });
});
