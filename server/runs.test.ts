import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { SpawnOptions } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkgraphLaunchConfig } from "../shared/types.ts";
import {
  ACTIVITY_CAP,
  ACTIVITY_EXTENSION_PATH,
  COORDINATOR_TOOLS_EXTENSION_PATH,
  CONTROL_EXTENSION_PATH,
  createRunManager,
  ONCHANGE_DEBOUNCE_MS,
  setPiSpawner,
  STOP_GRACE_MS,
} from "./runs.ts";

const FIXTURE = fileURLToPath(
  new URL("./fixtures/pi-rpc-events.jsonl", import.meta.url),
);

/** EventEmitter + PassThrough stand-in for the pi child. Data is emitted
 * synchronously so tests stay deterministic under fake timers. */
class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kills: NodeJS.Signals[] = [];

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal ?? "SIGTERM");
    return true;
  }

  emitStdout(text: string): void {
    this.stdout.emit("data", Buffer.from(text, "utf8"));
  }

  emitStderr(text: string): void {
    this.stderr.emit("data", Buffer.from(text, "utf8"));
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("exit", code, signal);
  }
}

interface SpawnCall {
  cmd: string;
  args: string[];
  opts: SpawnOptions;
}

function installSpawner(): { calls: SpawnCall[]; children: FakeChild[] } {
  const calls: SpawnCall[] = [];
  const children: FakeChild[] = [];
  setPiSpawner((cmd, args, opts) => {
    const child = new FakeChild();
    calls.push({ cmd, args, opts });
    children.push(child);
    return child;
  });
  return { calls, children };
}

function makeManager(config?: {
  defaults?: WorkgraphLaunchConfig;
  projectEnv?: (projectId: string) => Promise<Record<string, string>>;
}): {
  manager: ReturnType<typeof createRunManager>;
  changes: string[];
} {
  const changes: string[] = [];
  const manager = createRunManager({
    registry: {
      get: (id) =>
        id === "p1" || id === "p2"
          ? { id, name: id, path: `/repo/${id}` }
          : null,
      getLaunchConfig: () => config?.defaults ?? {},
    },
    onChange: (id) => changes.push(id),
    ...(config?.projectEnv ? { projectEnv: config.projectEnv } : {}),
  });
  return { manager, changes };
}

let piHome: string;
let priorPiHome: string | undefined;

beforeEach(async () => {
  priorPiHome = process.env.PWUI_PI_HOME;
  piHome = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-runs-"));
  process.env.PWUI_PI_HOME = piHome;
  // The install form seen on real machines is git:, not npm: — the preflight
  // must be a substring scan, so the fixture uses the awkward form.
  await fs.writeFile(
    path.join(piHome, "settings.json"),
    JSON.stringify({ packages: ["git:github.com/gjtorikian/pi-workgraph"] }),
  );
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  setPiSpawner(null);
  if (priorPiHome === undefined) delete process.env.PWUI_PI_HOME;
  else process.env.PWUI_PI_HOME = priorPiHome;
  await fs.rm(piHome, { recursive: true, force: true });
});

describe("launch preflight", () => {
  it("409s and spawns nothing when pi-workgraph is not among the packages", async () => {
    await fs.writeFile(
      path.join(piHome, "settings.json"),
      JSON.stringify({ packages: ["npm:something-else"] }),
    );
    const { calls } = installSpawner();
    const { manager } = makeManager();
    await expect(manager.launch("p1")).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("pi install npm:pi-workgraph"),
    });
    expect(calls).toHaveLength(0);
  });

  it("409s when settings.json is missing — no packages means no pi-workgraph", async () => {
    await fs.rm(path.join(piHome, "settings.json"));
    const { calls } = installSpawner();
    const { manager } = makeManager();
    await expect(manager.launch("p1")).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(0);
  });

  it("accepts the git: install form via substring scan", async () => {
    installSpawner();
    const { manager } = makeManager();
    const status = await manager.launch("p1");
    expect(status.state).toBe("starting");
  });

  it("404s for an unregistered project", async () => {
    installSpawner();
    const { manager } = makeManager();
    await expect(manager.launch("nope")).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("startup failures", () => {
  it("maps a spawn ENOENT to failed-to-start naming PATH", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    const err = Object.assign(new Error("spawn pi ENOENT"), {
      code: "ENOENT",
    });
    children[0]!.emit("error", err);
    const status = manager.status("p1");
    expect(status.state).toBe("failed-to-start");
    expect(status.error).toContain("PATH");
  });

  it("maps an exit inside the startup window to failed-to-start with the stderr tail", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    vi.advanceTimersByTime(1_000);
    children[0]!.emitStderr("credentials rejected by provider\n");
    children[0]!.exit(1);
    const status = manager.status("p1");
    expect(status.state).toBe("failed-to-start");
    expect(status.exitCode).toBe(1);
    expect(status.error).toBe("credentials rejected by provider");
  });

  it("maps an exit after the startup window to exited with its code", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    vi.advanceTimersByTime(10_000);
    children[0]!.exit(3);
    const status = manager.status("p1");
    expect(status.state).toBe("exited");
    expect(status.exitCode).toBe(3);
  });
});

describe("state machine", () => {
  it("flips starting → running on the first successfully parsed line", async () => {
    const { children } = installSpawner();
    const { manager, changes } = makeManager();
    await manager.launch("p1");
    expect(changes).toHaveLength(1); // launched → starting
    children[0]!.emitStdout('{"type":"agent_start"}\n');
    expect(manager.status("p1").state).toBe("running");
    expect(changes).toHaveLength(2); // state change notifies immediately
  });

  it("does not leave starting on a malformed line", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    children[0]!.emitStdout("definitely not json\n");
    expect(manager.status("p1").state).toBe("starting");
  });

  it("409s a second launch while live, then allows relaunch after exited", async () => {
    const { calls, children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    await expect(manager.launch("p1")).rejects.toMatchObject({ status: 409 });
    vi.advanceTimersByTime(5_000);
    children[0]!.exit(0);
    expect(manager.status("p1").state).toBe("exited");
    const relaunched = await manager.launch("p1");
    expect(relaunched.state).toBe("starting");
    expect(calls).toHaveLength(2);
  });

  it("reports the idle default shape for a project that never ran", () => {
    installSpawner();
    const { manager } = makeManager();
    expect(manager.status("p1")).toEqual({
      projectId: "p1",
      state: "stopped",
      startedAt: null,
      exitCode: null,
      error: null,
      activity: [],
      coordinatorInputs: [],
    });
  });
});

describe("stop", () => {
  it("sends SIGTERM, and an exit during stopping lands on stopped", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    children[0]!.emitStdout('{"type":"agent_start"}\n');
    const stopping = await manager.stop("p1");
    expect(stopping.state).toBe("stopping");
    expect(children[0]!.kills).toEqual(["SIGTERM"]);
    children[0]!.exit(0, "SIGTERM");
    const status = manager.status("p1");
    expect(status.state).toBe("stopped");
    expect(status.exitCode).toBe(0);
  });

  it("escalates to SIGKILL when the grace window expires, still stopped", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    await manager.stop("p1");
    expect(children[0]!.kills).toEqual(["SIGTERM"]);
    vi.advanceTimersByTime(STOP_GRACE_MS);
    expect(children[0]!.kills).toEqual(["SIGTERM", "SIGKILL"]);
    children[0]!.exit(null, "SIGKILL");
    const status = manager.status("p1");
    expect(status.state).toBe("stopped");
    expect(status.exitCode).toBeNull();
  });

  it("is a no-op for a project with nothing live", async () => {
    installSpawner();
    const { manager } = makeManager();
    const status = await manager.stop("p1");
    expect(status.state).toBe("stopped");
    expect(status.startedAt).toBeNull();
  });
});

describe("stdout parsing", () => {
  it("retains coordinator questions beyond the diagnostics cap and clears them when their tool finishes", async () => {
    const { children } = installSpawner();
    const { manager, changes } = makeManager();
    await manager.launch("p1");
    const child = children[0]!;
    const emit = (event: object) =>
      child.emitStdout(`${JSON.stringify(event)}\n`);
    emit({ type: "agent_start" });
    const before = changes.length;
    const question =
      "Compare the local implementation with the existing PR before choosing how to proceed?";
    emit({
      type: "tool_execution_start",
      toolName: "ask_user_question",
      toolCallId: "question-1",
      args: {
        questions: [
          {
            question,
            options: [
              { label: "Compare", description: "Keep all local work." },
            ],
          },
        ],
      },
    });
    expect(changes.length).toBeGreaterThan(before);
    const started = manager.status("p1").coordinatorInputs![0]!.startedAt;
    for (let i = 0; i < ACTIVITY_CAP + 2; i++)
      emit({
        type: "tool_execution_start",
        toolName: "bash",
        toolCallId: `shell-${i}`,
        args: {},
      });
    expect(
      manager
        .status("p1")
        .activity.some((a) => a.summary.includes("ask_user_question")),
    ).toBe(false);
    expect(manager.status("p1").coordinatorInputs).toEqual([
      {
        toolCallId: "question-1",
        startedAt: started,
        questions: [
          {
            question,
            options: [
              { label: "Compare", description: "Keep all local work." },
            ],
          },
        ],
      },
    ]);
    emit({ type: "tool_execution_end", toolCallId: "shell-1" });
    expect(manager.status("p1").coordinatorInputs).toHaveLength(1);
    const snapshot = manager.status("p1");
    snapshot.coordinatorInputs![0]!.questions[0]!.question = "Changed copy";
    expect(
      manager.status("p1").coordinatorInputs![0]!.questions[0]!.question,
    ).toBe(question);
    emit({
      type: "tool_execution_end",
      toolCallId: "question-1",
      isError: false,
    });
    expect(manager.status("p1").coordinatorInputs).toEqual([]);
    manager.killAll();
  });

  it("does not carry an old question into a newly launched coordinator", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    children[0]!.emitStdout(
      `${JSON.stringify({ type: "tool_execution_start", toolName: "ask_user_question", toolCallId: "q1", args: {} })}\n`,
    );
    expect(manager.status("p1").coordinatorInputs).toHaveLength(1);
    await manager.stop("p1");
    children[0]!.exit(0, "SIGTERM");
    expect(manager.status("p1").coordinatorInputs).toEqual([]);
    await manager.launch("p1");
    expect(manager.status("p1").coordinatorInputs).toEqual([]);
    manager.killAll();
  });

  it("replays the fixture into the expected activity digest", async () => {
    const fixture = await fs.readFile(FIXTURE, "utf8");
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    children[0]!.emitStdout(fixture);
    const status = manager.status("p1");
    expect(status.state).toBe("running");
    expect(status.activity.map((a) => [a.kind, a.summary])).toEqual([
      ["lifecycle", "agent started"],
      ["turn", "turn started"],
      ["message", "Claiming issue px-12 for implementation."],
      ["tool", 'tool: bash ({"command":"git status"})'],
      ["turn", "turn ended"],
      // The literal U+2028 inside the JSON string stayed inside ONE record —
      // a readline-style splitter would have torn it into garbage.
      ["message", "Line separator\u2028stays inside one record."],
      ["lifecycle", "agent ended"],
    ]);
  });

  it("reassembles a JSON record split across two data events", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    const line = '{"type":"turn_start"}\n';
    children[0]!.emitStdout(line.slice(0, 9));
    expect(manager.status("p1").activity).toHaveLength(0);
    children[0]!.emitStdout(line.slice(9));
    expect(manager.status("p1").activity.map((a) => a.summary)).toEqual([
      "turn started",
    ]);
  });

  it("skips a malformed line without corrupting state or the feed", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    children[0]!.emitStdout('{"type":"turn_start"}\n');
    children[0]!.emitStdout("%%% stream garbage %%%\n");
    const status = manager.status("p1");
    expect(status.state).toBe("running");
    expect(status.activity).toHaveLength(1);
  });

  it("tolerates a late flush after a terminal state without corrupting it", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    vi.advanceTimersByTime(5_000);
    children[0]!.exit(0);
    expect(manager.status("p1").state).toBe("exited");
    children[0]!.emitStdout('{"type":"agent_start"}\n');
    const status = manager.status("p1");
    expect(status.state).toBe("exited");
    expect(status.activity).toHaveLength(0);
  });

  it("caps the activity feed at ACTIVITY_CAP, dropping the oldest", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    const lines: string[] = [];
    for (let i = 0; i < ACTIVITY_CAP + 10; i++) {
      lines.push(
        `{"type":"tool_execution_start","toolName":"t","args":${i}}\n`,
      );
    }
    children[0]!.emitStdout(lines.join(""));
    const activity = manager.status("p1").activity;
    expect(activity).toHaveLength(ACTIVITY_CAP);
    expect(activity[0]!.summary).toBe("tool: t (10)");
    expect(activity.at(-1)!.summary).toBe(`tool: t (${ACTIVITY_CAP + 9})`);
  });
});

describe("onChange", () => {
  it("debounces activity chatter but fires immediately on state changes", async () => {
    const { children } = installSpawner();
    const { manager, changes } = makeManager();
    await manager.launch("p1");
    expect(changes).toHaveLength(1); // starting
    children[0]!.emitStdout('{"type":"agent_start"}\n');
    expect(changes).toHaveLength(2); // running, immediate
    children[0]!.emitStdout('{"type":"turn_start"}\n{"type":"turn_end"}\n');
    expect(changes).toHaveLength(2); // activity only — debounced
    vi.advanceTimersByTime(ONCHANGE_DEBOUNCE_MS);
    expect(changes).toHaveLength(3); // one coalesced activity notification
    children[0]!.exit(0, "SIGTERM");
    expect(changes).toHaveLength(4); // terminal state, immediate again
  });
});

describe("what one project's run is told", () => {
  it("never starts a publisher or outcome job inherited from an older installation", async () => {
    const { calls } = installSpawner();
    const { manager } = makeManager({
      defaults: {
        finalization: { instructions: "Push and open a PR" },
        subagentsExecutor: { enabled: true },
      },
      projectEnv: async () => ({
        WORKGRAPH_FINALIZATION: "legacy",
        WORKGRAPH_OUTCOME: "legacy",
      }),
    });
    await manager.launch("p1");
    expect(calls[0]!.opts.env).toMatchObject({
      WORKGRAPH_FINALIZATION: "",
      WORKGRAPH_OUTCOME: "",
      WORKGRAPH_PLAN_APPROVAL: "auto",
    });
  });
  it("adds the project's own environment, each project its own", async () => {
    const { calls } = installSpawner();
    const { manager } = makeManager({
      defaults: { subagentsExecutor: { enabled: true } },
      projectEnv: async (id) => ({
        WORKGRAPH_CHECK: `{"command":"test ${id}"}`,
      }),
    });
    await manager.launch("p1");
    await manager.launch("p2");
    const envOf = (n: number) => calls[n]!.opts.env as Record<string, string>;
    expect(envOf(0).WORKGRAPH_CHECK).toBe('{"command":"test p1"}');
    expect(envOf(1).WORKGRAPH_CHECK).toBe('{"command":"test p2"}');
    // The global launch config still applies beside it.
    expect(envOf(0).WORKGRAPH_SUBAGENTS_EXECUTOR).toBe('{"enabled":true}');
  });

  // A repo that cannot be read for its check is no reason to run nothing.
  it("still starts the run when the project's environment cannot be worked out", async () => {
    const { calls } = installSpawner();
    const { manager } = makeManager({
      projectEnv: async () => {
        throw new Error("EACCES");
      },
    });
    const status = await manager.launch("p1");
    expect(status.state).toBe("starting");
    expect(calls).toHaveLength(1);
  });

  it("starts one run when two launches race", async () => {
    const { calls } = installSpawner();
    const { manager } = makeManager({ projectEnv: async () => ({}) });
    const results = await Promise.allSettled([
      manager.launch("p1"),
      manager.launch("p1"),
    ]);
    expect(calls).toHaveLength(1);
    expect(results.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
  });
});

describe("spawn assembly", () => {
  it("spawns argv+env with no shell: config env over process.env, non-default flags only", async () => {
    process.env.PWUI_RUNS_TEST_CANARY = "ambient";
    try {
      const { calls } = installSpawner();
      const { manager } = makeManager({
        defaults: {
          pollMs: 15_000,
          subagentsExecutor: { enabled: true },
        },
      });
      await manager.launch("p1");
      const call = calls[0]!;
      expect(call.cmd).toBe("pi");
      expect(call.args).toEqual([
        "--mode",
        "rpc",
        "--extension",
        ACTIVITY_EXTENSION_PATH,
        "--extension",
        COORDINATOR_TOOLS_EXTENSION_PATH,
        "--extension",
        CONTROL_EXTENSION_PATH,
        "--workgraph-poll-ms=15000",
      ]);
      expect(call.opts.cwd).toBe("/repo/p1");
      // stdin stays "pipe" and open — RPC mode reads commands from it.
      expect(call.opts.stdio).toEqual(["pipe", "pipe", "pipe"]);
      const env = call.opts.env as Record<string, string>;
      expect(env.PWUI_RUNS_TEST_CANARY).toBe("ambient"); // ambient preserved
      expect(env.WORKGRAPH_SUBAGENTS_EXECUTOR).toBe('{"enabled":true}');
    } finally {
      delete process.env.PWUI_RUNS_TEST_CANARY;
    }
  });

  // `npm start` sets NODE_ENV=production for the board. The coordinator gives
  // its environment to each check, and with that value `npm ci` installs no
  // devDependencies: the check of a card then fails with no test runner.
  it("does not give the board's NODE_ENV to the coordinator", async () => {
    const prior = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const { calls } = installSpawner();
      const { manager } = makeManager({
        defaults: { subagentsExecutor: { enabled: true } },
      });
      await manager.launch("p1");
      const env = calls[0]!.opts.env as Record<string, string>;
      expect(env).not.toHaveProperty("NODE_ENV");
      expect(env.WORKGRAPH_SUBAGENTS_EXECUTOR).toBe('{"enabled":true}');
    } finally {
      if (prior === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prior;
    }
  });

  it("gives the coordinator a NODE_ENV that the project sets", async () => {
    const prior = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const { calls } = installSpawner();
      const { manager } = makeManager({
        projectEnv: async () => ({ NODE_ENV: "test" }),
      });
      await manager.launch("p1");
      expect((calls[0]!.opts.env as Record<string, string>).NODE_ENV).toBe(
        "test",
      );
    } finally {
      if (prior === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prior;
    }
  });
});

describe("killAll", () => {
  it("SIGKILLs every live child synchronously and reports the count", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    await manager.launch("p2");
    expect(manager.killAll()).toBe(2);
    expect(children[0]!.kills).toEqual(["SIGKILL"]);
    expect(children[1]!.kills).toEqual(["SIGKILL"]);
    expect(manager.status("p1").state).toBe("stopped");
    expect(manager.status("p2").state).toBe("stopped");
  });

  it("counts nothing when every run is already terminal", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    vi.advanceTimersByTime(5_000);
    children[0]!.exit(0);
    expect(manager.killAll()).toBe(0);
  });
});

describe("per-issue RPC control", () => {
  function control(child: FakeChild, value: unknown) {
    child.emitStdout(
      `${JSON.stringify({ type: "extension_ui_request", method: "setStatus", statusKey: "pi-workgraph-ui-control", statusText: JSON.stringify(value) })}\n`,
    );
  }
  it("uses the registered slash command and waits for its correlated acknowledgement without stopping the project", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    const child = children[0]!;
    control(child, { connected: true });
    expect(manager.status("p1").controlsConnected).toBe(true);
    const pending = manager.haltIssue("p1", {
      issueId: "p1-1",
      leaseEpoch: 4,
      workflowRunId: "run/old",
    });
    const command = JSON.parse(child.stdin.read().toString());
    expect(command.type).toBe("prompt");
    expect(command.message).toMatch(/^\/workgraph-ui-halt /);
    const request = JSON.parse(
      Buffer.from(command.message.split(" ")[1], "base64url").toString(),
    );
    expect(request).toMatchObject({
      issueId: "p1-1",
      leaseEpoch: 4,
      workflowRunId: "run/old",
    });
    let done = false;
    void pending.then(() => {
      done = true;
    });
    control(child, { requestId: "different-request", warning: null });
    await Promise.resolve();
    expect(done).toBe(false);
    control(child, { requestId: request.requestId, warning: null });
    await expect(pending).resolves.toMatchObject({ warning: null });
    expect(child.kills).toEqual([]);
  });
  it("never sends a slash command to an older coordinator without the control handshake", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    expect(
      (await manager.haltIssue("p1", { issueId: "p1-1", leaseEpoch: 4 }))
        .warning,
    ).toContain("could not be contacted");
    expect(children[0]!.stdin.read()).toBeNull();
  });
  it("reports unconfirmed cancellation when the coordinator exits during the command", async () => {
    const { children } = installSpawner();
    const { manager } = makeManager();
    await manager.launch("p1");
    const child = children[0]!;
    control(child, { connected: true });
    const pending = manager.haltIssue("p1", { issueId: "p1-1", leaseEpoch: 4 });
    child.exit(1);
    expect((await pending).warning).toContain("stopped before");
  });
});
