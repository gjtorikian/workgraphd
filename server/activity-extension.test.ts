import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  ACTIVITY_STATUS_KEY,
  activityPacket,
  outputMilestones,
} from "../shared/activity.ts";
import extension from "./activity-extension.ts";
import { createRunManager, setPiSpawner } from "./runs.ts";

const at = "2026-09-08T16:42:00Z";
function harness(setStatus = vi.fn()) {
  const bus = new EventEmitter();
  const hooks: Record<string, (...args: any[]) => void> = {};
  extension({
    events: {
      on(name, handler) {
        bus.on(name, handler);
        return () => {
          bus.off(name, handler);
        };
      },
    },
    on(name, handler) {
      hooks[name] = handler;
    },
  });
  hooks.session_start!({}, { ui: { setStatus } });
  const emit = (channel: string, data: object = {}) =>
    bus.emit(`workgraph:v1:${channel}`, {
      protocolVersion: 1,
      occurredAt: at,
      issueId: "wg-1",
      workflowRunId: "workflow-1",
      executionId: "execution-1",
      ...data,
    });
  const request = (role = "implementer", suffix = "1") => {
    emit("run:request", {
      messageId: `request-${suffix}`,
      issue: { id: "wg-1" },
      role,
    });
    emit("run:accepted", {
      inReplyTo: `request-${suffix}`,
      executionId: `execution-${suffix}`,
    });
  };
  return { emit, request, hooks };
}
afterEach(() => {
  setPiSpawner(null);
  vi.useRealTimers();
});

it("routes worker events through native Pi RPC into the run manager without a parent model turn", async () => {
  const prior = process.env.PWUI_PI_HOME;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-activity-"));
  process.env.PWUI_PI_HOME = tmp;
  class Child extends EventEmitter {
    stdout = new PassThrough();
    stderr = new PassThrough();
    kill() {
      return true;
    }
  }
  const child = new Child();
  setPiSpawner(() => child);
  const manager = createRunManager({
    registry: {
      get: () => ({ id: "p1", name: "Test", path: tmp }),
      getLaunchConfig: () => ({}),
    },
    onChange: vi.fn(),
  });
  try {
    await fs.writeFile(
      path.join(tmp, "settings.json"),
      JSON.stringify({ packages: ["/local/pi-workgraph"] }),
    );
    await manager.launch("p1");
    const h = harness(
      vi.fn((statusKey, statusText) => {
        const frame =
          JSON.stringify({
            type: "extension_ui_request",
            method: "setStatus",
            statusKey,
            statusText,
          }) + "\n";
        // Exercise chunk framing as well as the observer and parser.
        child.stdout.emit("data", frame.slice(0, 30));
        child.stdout.emit("data", frame.slice(30));
      }),
    );
    expect(manager.status("p1").activityConnected).toBe(true);
    h.request();
    h.emit("run:progress", {
      role: "implementer",
      model: "provider/astra",
      note: "tool: bash (4 calls)",
      output: ["BUILD SUCCESSFUL in 5s"],
    });
    h.emit("run:progress", {
      role: "implementer",
      model: "provider/astra",
      note: "tool: bash (4 calls)",
      output: ["BUILD SUCCESSFUL in 5s"],
    });
    h.emit("run:completed", {
      outcome: "success",
      provenance: { model: "provider/astra" },
      evidence: ["Tests passed"],
    });
    h.request("finalizer", "2");
    h.emit("run:completed", {
      executionId: "execution-2",
      outcome: "success",
      provenance: { model: "provider/astra" },
      finalization: {
        outcome: "blocked",
        summary: "Checks still failing",
        artifacts: ["https://example.com/pull/42"],
      },
    });
    h.emit("activity", { phase: "escalated", summary: "Checks still failing" });
    const status = manager.status("p1");
    expect(status.state).toBe("running");
    expect(
      status.activity.filter((e) => e.summary === "BUILD SUCCESSFUL in 5s"),
    ).toHaveLength(1);
    expect(status.activity.find((e) => e.kind === "tool")).toMatchObject({
      at,
      issueId: "wg-1",
      workflowRunId: "workflow-1",
      executionId: "execution-1",
      role: "implementer",
      model: "provider/astra",
    });
    expect(status.activity.at(-2)).toMatchObject({
      summary: "Delivery worker finished: blocked — Checks still failing",
      role: "finalizer",
      links: ["https://example.com/pull/42"],
    });
    expect(status.activity.at(-1)?.summary).toBe(
      "escalated · Checks still failing",
    );
    const length = status.activity.length;
    h.hooks.session_shutdown!({}, {});
    h.emit("run:progress", { note: "late" });
    expect(manager.status("p1").activity).toHaveLength(length);
  } finally {
    manager.killAll();
    if (prior === undefined) delete process.env.PWUI_PI_HOME;
    else process.env.PWUI_PI_HOME = prior;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

it("describes a decision request as paused instead of a failed implementation", () => {
  const setStatus = vi.fn();
  const h = harness(setStatus);
  h.request();
  h.emit("run:completed", {
    outcome: "blocked",
    decisionQuestion: "Keep compatibility?",
    workerPending: true,
  });
  const packet = JSON.parse(setStatus.mock.calls.at(-1)![1]);
  expect(packet).toMatchObject({
    summary: "Needs your decision: Keep compatibility?",
    executionState: "interrupted",
  });
});

it("ignores malformed/foreign frames and refuses unsafe links", () => {
  const frame = {
    type: "extension_ui_request",
    method: "setStatus",
    statusKey: ACTIVITY_STATUS_KEY,
    statusText: JSON.stringify({
      at,
      kind: "message",
      summary: "Link",
      links: [
        "javascript:alert(1)",
        "https://user:pass@example.com/",
        "https://example.com/pr/1",
      ],
    }),
  };
  expect(activityPacket(frame)).toEqual({
    entry: {
      at,
      kind: "message",
      summary: "Link",
      links: ["https://example.com/pr/1"],
    },
  });
  expect(
    activityPacket({ ...frame, statusKey: "some-other-extension" }),
  ).toBeNull();
  expect(activityPacket({ ...frame, statusText: "invalid" })).toBeNull();
  expect(
    activityPacket({
      ...frame,
      statusText: JSON.stringify({
        at: "invalid",
        kind: "message",
        summary: "x",
      }),
    }),
  ).toBeNull();
  expect(
    activityPacket({ ...frame, statusText: "x".repeat(12001) }),
  ).toBeNull();
});

it("reports useful milestones without echoing arbitrary tool output or claiming failed commands succeeded", () => {
  expect(
    outputMilestones([
      "export SECRET=private",
      "source code",
      "Command timed out after 120 seconds",
      "[workgraph/test abc1234] fix: test",
      " * [new branch] HEAD -> workgraph/test",
      "https://example.com/pr/3",
    ]),
  ).toEqual([
    { summary: "Command timed out after 120 seconds" },
    { summary: "Commit created: abc1234" },
    { summary: "Branch pushed: workgraph/test" },
    { summary: "Worker reported a link", links: ["https://example.com/pr/3"] },
  ]);
});

it("a broken UI observer cannot throw into the workflow", () => {
  const h = harness(
    vi.fn(() => {
      throw new Error("disconnected");
    }),
  );
  expect(() => {
    h.request();
    h.emit("run:progress", { note: "working" });
    h.emit("run:completed", { outcome: "failure" });
  }).not.toThrow();
});

it("carries queue/start states, keeps quiet executions beyond the log cap, and never labels legacy acceptance started", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-execution-"));
  const prior = process.env.PWUI_PI_HOME;
  process.env.PWUI_PI_HOME = tmp;
  class Child extends EventEmitter {
    stdout = new PassThrough();
    stderr = new PassThrough();
    kill() {
      return true;
    }
  }
  const child = new Child();
  setPiSpawner(() => child);
  const manager = createRunManager({
    registry: {
      get: () => ({ id: "p1", name: "Test", path: tmp }),
      getLaunchConfig: () => ({}),
    },
    onChange: vi.fn(),
  });
  try {
    await fs.writeFile(
      path.join(tmp, "settings.json"),
      JSON.stringify({ packages: ["/local/pi-workgraph"] }),
    );
    await manager.launch("p1");
    const h = harness(
      vi.fn((statusKey, statusText) =>
        child.stdout.emit(
          "data",
          JSON.stringify({
            type: "extension_ui_request",
            method: "setStatus",
            statusKey,
            statusText,
          }) + "\n",
        ),
      ),
    );
    h.request("revision");
    expect(manager.status("p1").executions?.[0]).toMatchObject({
      state: "accepted",
      note: "Revision accepted",
    });
    h.emit("run:progress", {
      executionState: "queued",
      queuePosition: 2,
      note: "Waiting for an executor slot",
    });
    expect(manager.status("p1").executions?.[0]).toMatchObject({
      state: "queued",
      queuePosition: 2,
    });
    expect(
      manager.status("p1").executions?.[0]?.lastActivityAt,
    ).toBeUndefined();
    for (let i = 0; i < 250; i++)
      h.emit("run:progress", {
        executionId: "other",
        issueId: "busy",
        role: "planner",
        note: `tool: read (${i} calls)`,
      });
    expect(
      manager.status("p1").activity.some((e) => e.issueId === "wg-1"),
    ).toBe(false);
    expect(
      manager.status("p1").executions?.find((e) => e.issueId === "wg-1")?.state,
    ).toBe("queued");
    h.emit("run:progress", {
      executionState: "starting",
      note: "Executor launching worker",
    });
    expect(
      manager.status("p1").executions?.find((e) => e.issueId === "wg-1"),
    ).toMatchObject({ state: "starting" });
    expect(
      manager.status("p1").executions?.find((e) => e.issueId === "wg-1")
        ?.lastActivityAt,
    ).toBeUndefined();
    h.emit("run:progress", {
      executionState: "working",
      note: "tool: bash (1 calls)",
    });
    expect(
      manager.status("p1").executions?.find((e) => e.issueId === "wg-1"),
    ).toMatchObject({ state: "working", lastActivityAt: at });
  } finally {
    manager.killAll();
    if (prior === undefined) delete process.env.PWUI_PI_HOME;
    else process.env.PWUI_PI_HOME = prior;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
