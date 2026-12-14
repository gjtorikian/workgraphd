import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import extension, { CANCEL_TIMEOUT_MS } from "./control-extension.ts";
import {
  CONTROL_STATUS_KEY,
  HALT_COMMAND,
  ISSUE_HALT_EVENT,
} from "../shared/control.ts";

function harness() {
  const bus = new EventEmitter();
  const status = vi.fn();
  const ctx = { ui: { setStatus: status } };
  type Context = typeof ctx;
  let command: { handler(args: string, ctx: Context): Promise<void> };
  const pi = {
    events: {
      on(name: string, handler: (value: unknown) => void) {
        bus.on(name, handler);
        return () => {
          bus.off(name, handler);
        };
      },
      emit(name: string, value: unknown) {
        bus.emit(name, value);
      },
    },
    on(
      _name: "session_start",
      handler: (event: unknown, ctx: Context) => void,
    ) {
      handler({}, ctx);
    },
    registerCommand(name: string, value: typeof command) {
      expect(name).toBe(HALT_COMMAND);
      command = value;
    },
  };
  extension(pi);
  return {
    bus,
    status,
    halt: (extra = {}) =>
      command.handler(
        Buffer.from(
          JSON.stringify({
            requestId: "request-1",
            issueId: "issue-1",
            leaseEpoch: 4,
            ...extra,
          }),
        ).toString("base64url"),
        ctx,
      ),
  };
}
afterEach(() => vi.useRealTimers());
describe("native issue control", () => {
  it("detaches the issue before cancelling every owned workflow, including a reviewer with a different execution id", async () => {
    const { bus, status, halt } = harness();
    expect(status).toHaveBeenCalledWith(
      CONTROL_STATUS_KEY,
      '{"connected":true}',
    );
    const cancelled: string[] = [];
    let detached = false;
    bus.on(ISSUE_HALT_EVENT, (notice) => {
      detached = true;
      notice.workflowRunIds.push("review-run", "original-run");
    });
    bus.on("workgraph:v1:run:cancel", (request) => {
      expect(detached).toBe(true);
      expect(request.executionId).toBeUndefined();
      cancelled.push(request.workflowRunId);
      bus.emit("workgraph:v1:run:cancelled", {
        ...request,
        executionId: "current-reviewer",
      });
    });
    await halt({ workflowRunId: "original-run" });
    expect(cancelled).toEqual(["original-run", "review-run"]);
    expect(JSON.parse(status.mock.calls.at(-1)![1])).toEqual({
      requestId: "request-1",
      warning: null,
    });
    expect(bus.listenerCount("workgraph:v1:run:cancelled")).toBe(0);
  });
  it("does not mistake another issue's acknowledgement for cancellation and bounds the wait", async () => {
    vi.useFakeTimers();
    const { bus, status, halt } = harness();
    const result = halt({ workflowRunId: "run-1" });
    bus.emit("workgraph:v1:run:cancelled", {
      protocolVersion: 1,
      workflowRunId: "run-1",
      issueId: "another-issue",
    });
    expect(status).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CANCEL_TIMEOUT_MS);
    await result;
    expect(JSON.parse(status.mock.calls.at(-1)![1]).warning).toContain(
      "did not confirm",
    );
    expect(bus.listenerCount("workgraph:v1:run:cancelled")).toBe(0);
  });
  it("acks a queued issue with no run without cancelling other work", async () => {
    const { bus, status, halt } = harness();
    const cancel = vi.fn();
    bus.on("workgraph:v1:run:cancel", cancel);
    await halt();
    expect(cancel).not.toHaveBeenCalled();
    expect(JSON.parse(status.mock.calls.at(-1)![1]).warning).toBeNull();
  });
});
