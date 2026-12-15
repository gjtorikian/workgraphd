import { retainExecution } from "../shared/execution.ts";
import { randomUUID } from "node:crypto";
import {
  controlPacket,
  HALT_COMMAND,
  type HaltCommand,
  type ControlReply,
} from "../shared/control.ts";
/**
 * Run manager: one long-lived `pi --mode rpc` coordinator child per project.
 *
 * RPC mode is pi's documented headless embed path. The pi-workgraph
 * coordinator needs no prompt — its poll timer starts on `session_start`
 * (pi-workgraph src/coordinator.ts:2753), so a promptless RPC session claims
 * approved issues autonomously. The child's stdout is a strict-JSONL event
 * stream we digest into a bounded activity feed; its lifecycle is the run
 * state phase 3 renders.
 *
 * Child hardening exists because of documented incidents (orphaned children
 * at ppid 1 after `tsx watch` reloads): every live child is tracked,
 * `killAll()` is wired into every process exit path, and `setPiSpawner` lets
 * every test run against a fake child.
 *
 * `stop()` sends SIGTERM first with a grace window rather than killing
 * outright. pi's `session_shutdown` teardown (coordinator.ts:2361-2375)
 * clears timers and RELEASES held workgraph leases — a straight SIGKILL skips
 * that, leaving leases held for up to leaseTtlMs (~5 min) while the badge
 * says "stopped". SIGKILL is only the fallback for a child that ignores the
 * grace window (and the only option on `process.on("exit")`, where handlers
 * must stay synchronous).
 *
 * Stream framing: pi's rpc.md mandates strict JSONL split on `\n` ONLY. Node
 * `readline` is explicitly non-compliant — it also splits on U+2028/U+2029,
 * which are valid inside JSON strings. The parse loop below is the reference
 * `buffer.indexOf("\n")` loop from rpc.md.
 */
import { spawn, type SpawnOptions } from "node:child_process";
import fs from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { activityPacket } from "../shared/activity.ts";
import { updateCoordinatorInputs } from "../shared/coordinatorInput.ts";
import type { RunActivityEntry, RunState, RunStatus } from "../shared/types.ts";
import { userSettingsPath } from "./piSettings.ts";
import { buildLaunchArgs } from "./launch.ts";
import { piEnv } from "./piEnv.ts";
import type { Registry } from "./registry.ts";
import { HttpError } from "./workgraph.ts";

/** An exit this soon after spawn is a startup failure (ENOENT-adjacent,
 * model-credential death, bad flag), not a run that "exited". */
export const STARTUP_WINDOW_MS = 3_000;
/** How long a SIGTERM'd coordinator gets to run session_shutdown (lease
 * release) before the SIGKILL fallback. */
export const STOP_GRACE_MS = 8_000;
/** Activity ring buffer size — the feed is a digest, not a log. */
export const ACTIVITY_CAP = 200;
/** Activity-driven onChange debounce; state changes notify immediately.
 * Matches the spirit of the watcher's 300ms debounce. */
export const ONCHANGE_DEBOUNCE_MS = 300;
/** How much trailing stderr to keep as the failed-to-start reason. */
const STDERR_TAIL_CHARS = 2_048;
/** How much of a tool call's args to show in its activity line. */
const TOOL_ARGS_PREVIEW_CHARS = 60;
export const ACTIVITY_EXTENSION_PATH = fileURLToPath(
  new URL("./activity-extension.ts", import.meta.url),
);
export const COORDINATOR_TOOLS_EXTENSION_PATH = fileURLToPath(
  new URL("./coordinator-tools-extension.ts", import.meta.url),
);
export const CONTROL_EXTENSION_PATH = fileURLToPath(
  new URL("./control-extension.ts", import.meta.url),
);

/**
 * The slice of ChildProcess the manager needs — narrow on purpose so tests
 * can hand in an EventEmitter-backed fake instead of a real child.
 */
export interface ChildLike {
  stdin?: NodeJS.WritableStream | null;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "error", listener: (err: Error) => void): this;
  on(
    event: "exit" | "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
}

/** Test seam: build a pi invocation without a real child process. */
export type PiSpawner = (
  cmd: string,
  args: string[],
  opts: SpawnOptions,
) => ChildLike;

const defaultSpawner: PiSpawner = (cmd, args, opts) => spawn(cmd, args, opts);

let spawner: PiSpawner = defaultSpawner;

/** Swap the pi spawner (tests); null restores the real one. */
export function setPiSpawner(fn: PiSpawner | null): void {
  spawner = fn ?? defaultSpawner;
}

interface RunRecord {
  controls: Map<
    string,
    {
      resolve: (reply: ControlReply) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  status: RunStatus;
  child: ChildLike | null;
  spawnedAtMs: number;
  /** Unemitted stdout tail — everything after the last `\n`. */
  stdoutBuffer: string;
  /** Multibyte-safe decode across chunk boundaries (rpc.md reference loop). */
  decoder: StringDecoder;
  stderrTail: string;
  /** Stream garbage is counted, never thrown — see handleLine. */
  unparseableLines: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
  notifyTimer: ReturnType<typeof setTimeout> | null;
}

function isTerminal(state: RunState): boolean {
  return (
    state === "stopped" || state === "exited" || state === "failed-to-start"
  );
}

export function isLive(state: RunState): boolean {
  return !isTerminal(state);
}

/**
 * Preflight, fail loud: a bare pi session without the pi-workgraph extension
 * would start, idle, and claim nothing — that must be an error, not a silent
 * run. The check is a SUBSTRING scan of the configured packages because the
 * install form varies: this machine lists it as
 * `git:github.com/gjtorikian/pi-workgraph`, not `npm:pi-workgraph`. A
 * missing or unparseable settings.json also fails — no packages means no
 * pi-workgraph.
 */
async function preflightWorkgraph(): Promise<void> {
  const file = userSettingsPath();
  const refusal = new HttpError(
    409,
    "pi-workgraph is not installed for pi — run: pi install npm:pi-workgraph",
  );
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    throw refusal;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw refusal;
  }
  const packages =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { packages?: unknown }).packages
      : undefined;
  const found =
    Array.isArray(packages) &&
    packages.some(
      (entry) => typeof entry === "string" && entry.includes("pi-workgraph"),
    );
  if (!found) throw refusal;
}

/**
 * Digest one parsed RPC event into an activity line, or null to skip it.
 * Unknown kinds are SKIPPED, never an error — pi upgrades add event types,
 * and the feed going quieter beats the manager crashing. `message_update`
 * streaming deltas are skipped on purpose: they carry no cumulative text
 * (json.md), and the feed is a digest, not a log.
 */
function activityFor(
  event: unknown,
): Pick<RunActivityEntry, "kind" | "summary"> | null {
  if (!event || typeof event !== "object") return null;
  const record = event as Record<string, unknown>;
  switch (record.type) {
    case "agent_start":
      return { kind: "lifecycle", summary: "agent started" };
    case "agent_end":
      return { kind: "lifecycle", summary: "agent ended" };
    case "turn_start":
      return { kind: "turn", summary: "turn started" };
    case "turn_end":
      return { kind: "turn", summary: "turn ended" };
    case "tool_execution_start": {
      const toolName =
        typeof record.toolName === "string" ? record.toolName : "unknown";
      let preview = "";
      if (record.args !== undefined) {
        try {
          preview = JSON.stringify(record.args) ?? "";
        } catch {
          preview = "";
        }
      }
      if (preview.length > TOOL_ARGS_PREVIEW_CHARS) {
        preview = `${preview.slice(0, TOOL_ARGS_PREVIEW_CHARS)}…`;
      }
      return {
        kind: "tool",
        summary: preview
          ? `tool: ${toolName} (${preview})`
          : `tool: ${toolName}`,
      };
    }
    case "message_end": {
      const line = firstAssistantLine(record.message);
      return line ? { kind: "message", summary: line } : null;
    }
    default:
      return null;
  }
}

/**
 * First line of an assistant message's text content. Split on `\n` ONLY —
 * a U+2028 inside the text stays inside the summary, same rule as the
 * stream framing.
 */
function firstAssistantLine(message: unknown): string | null {
  if (!message || typeof message !== "object") return null;
  const m = message as { role?: unknown; content?: unknown };
  if (m.role !== "assistant") return null;
  let text: string | null = null;
  if (typeof m.content === "string") {
    text = m.content;
  } else if (Array.isArray(m.content)) {
    for (const block of m.content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        text = (block as { text: string }).text;
        break;
      }
    }
  }
  if (!text) return null;
  const line = text.split("\n").find((l) => l.trim().length > 0);
  return line ? line.trim() : null;
}

export interface RunManagerDeps {
  onChild?: (id: string, e: unknown) => void;
  onActivity?: (id: string, e: RunActivityEntry) => void;
  registry: Pick<Registry, "get" | "getLaunchConfig">;
  /** → broadcast run-changed. Immediate on state changes; activity chatter
   * is debounced so a busy stream cannot melt the WS channel. */
  onChange: (projectId: string) => void;
  /** What one project's coordinator is told beyond the global launch config:
   * today, its check (server/projectCheck.ts). Absent adds nothing. */
  projectEnv?: (projectId: string) => Promise<Record<string, string>>;
}

export type RunManager = ReturnType<typeof createRunManager>;

/** Factory so index.ts owns the singleton and tests build their own. */
export function createRunManager(deps: RunManagerDeps) {
  const records = new Map<string, RunRecord>();

  function snapshot(record: RunRecord): RunStatus {
    return {
      ...record.status,
      activity: [...record.status.activity],
      executions: record.status.executions?.map((e) => ({ ...e })) ?? [],
      coordinatorInputs: isTerminal(record.status.state)
        ? []
        : structuredClone(record.status.coordinatorInputs ?? []),
    };
  }

  /** Never-run default. RunState has no "idle" member (the union is pinned
   * by the wire contract), so a project with no record reports "stopped"
   * with a null startedAt — distinguishable from a run we actually ended. */
  function idleStatus(projectId: string): RunStatus {
    return {
      projectId,
      state: "stopped",
      startedAt: null,
      exitCode: null,
      error: null,
      activity: [],
      coordinatorInputs: [],
    };
  }

  function clearGrace(record: RunRecord): void {
    if (record.graceTimer) {
      clearTimeout(record.graceTimer);
      record.graceTimer = null;
    }
  }

  /** State changes flush any pending activity debounce and notify NOW — a
   * trailing-edge debounce must never delay a terminal state behind
   * activity chatter. */
  function notifyStateChange(record: RunRecord): void {
    if (record.notifyTimer) {
      clearTimeout(record.notifyTimer);
      record.notifyTimer = null;
    }
    deps.onChange(record.status.projectId);
  }

  function notifyActivity(record: RunRecord): void {
    if (record.notifyTimer) return;
    record.notifyTimer = setTimeout(() => {
      record.notifyTimer = null;
      deps.onChange(record.status.projectId);
    }, ONCHANGE_DEBOUNCE_MS);
    // Never hold the process open just to announce feed chatter.
    record.notifyTimer.unref?.();
  }

  function pushActivity(
    record: RunRecord,
    entry: Omit<RunActivityEntry, "at"> & { at?: string },
  ): void {
    const recorded = { at: new Date().toISOString(), ...entry };
    record.status.activity.push(recorded);
    deps.onActivity?.(record.status.projectId, recorded);
    record.status.executions = retainExecution(
      record.status.executions ?? [],
      recorded,
    );
    if (record.status.activity.length > ACTIVITY_CAP) {
      record.status.activity.shift();
    }
  }

  function handleLine(record: RunRecord, line: string): void {
    // stdout can flush after `exit` fires; a late line must never corrupt a
    // terminal state (state is child-liveness-based, not stream-based).
    if (isTerminal(record.status.state)) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // Stream garbage is skipped and counted, never thrown.
      record.unparseableLines += 1;
      return;
    }
    if (record.status.state === "starting") {
      record.status.state = "running";
      notifyStateChange(record);
    }
    const pending = record.status.coordinatorInputs ?? [];
    const next = updateCoordinatorInputs(
      pending,
      event,
      new Date().toISOString(),
    );
    if (next !== pending) {
      record.status.coordinatorInputs = next;
      notifyStateChange(record);
    }
    const control =
      event && typeof event === "object"
        ? controlPacket(event as Record<string, unknown>)
        : null;
    if (control) {
      if ("connected" in control) record.status.controlsConnected = true;
      else {
        const waiting = record.controls.get(control.requestId);
        if (waiting) {
          clearTimeout(waiting.timer);
          record.controls.delete(control.requestId);
          waiting.resolve(control);
        }
      }
      notifyActivity(record);
      return;
    }
    const msg = event as Record<string, unknown>;
    if (
      msg?.type === "extension_ui_request" &&
      msg.method === "setStatus" &&
      msg.statusKey === "workgraphd:child" &&
      typeof msg.statusText === "string" &&
      msg.statusText.length <= 32000
    ) {
      try {
        deps.onChild?.(record.status.projectId, JSON.parse(msg.statusText));
      } catch {
        /* Advisory only. */
      }
      return;
    }
    const packet =
      event && typeof event === "object"
        ? activityPacket(event as Record<string, unknown>)
        : null;
    if (packet) {
      record.status.activityConnected = true;
      if ("entry" in packet) pushActivity(record, packet.entry);
      notifyActivity(record);
      return;
    }
    const entry = activityFor(event);
    if (entry) {
      pushActivity(record, entry);
      notifyActivity(record);
    }
  }

  function onStdout(record: RunRecord, chunk: Buffer | string): void {
    record.stdoutBuffer +=
      typeof chunk === "string" ? chunk : record.decoder.write(chunk);
    // rpc.md's reference framing loop: split on `\n` only, strip a trailing
    // `\r`. Generic line readers are non-compliant (U+2028/U+2029).
    for (;;) {
      const newline = record.stdoutBuffer.indexOf("\n");
      if (newline === -1) break;
      let line = record.stdoutBuffer.slice(0, newline);
      record.stdoutBuffer = record.stdoutBuffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length === 0) continue;
      handleLine(record, line);
    }
  }

  function onStderr(record: RunRecord, chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    // Bounded tail (~2KB): enough to carry a model-credential stack trace
    // into `error` without a chatty child growing server RSS.
    record.stderrTail = (record.stderrTail + text).slice(-STDERR_TAIL_CHARS);
  }

  function wire(record: RunRecord, child: ChildLike): void {
    child.on("error", (err) => {
      disconnectControls(record);
      if (isTerminal(record.status.state)) return;
      clearGrace(record);
      record.status.state = "failed-to-start";
      record.status.error =
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? "pi is not on the server's PATH — start the server from a shell " +
            "where `which pi` works"
          : err.message;
      record.child = null;
      notifyStateChange(record);
    });

    // `exit`, not `close`: state is decided by child LIVENESS (the zombie-
    // state mitigation). Stream flushes that straggle in afterwards are
    // tolerated by the terminal-state guard in handleLine.
    child.on("exit", (code) => {
      disconnectControls(record);
      if (isTerminal(record.status.state)) return;
      clearGrace(record);
      record.status.exitCode = code;
      if (record.status.state === "stopping") {
        // Exit under stop() is a success, whatever the code — the exitCode
        // is recorded but not treated as failure.
        record.status.state = "stopped";
      } else if (Date.now() - record.spawnedAtMs < STARTUP_WINDOW_MS) {
        // Model-credential failures die in here with their stderr visible.
        record.status.state = "failed-to-start";
        const tail = record.stderrTail.trim();
        record.status.error =
          tail || `pi exited with code ${code ?? "unknown"} during startup`;
      } else {
        record.status.state = "exited";
      }
      record.child = null;
      notifyStateChange(record);
    });

    child.stdin?.on("error", () => disconnectControls(record));
    child.stdout?.on("data", (chunk: Buffer | string) =>
      onStdout(record, chunk),
    );
    child.stderr?.on("data", (chunk: Buffer | string) =>
      onStderr(record, chunk),
    );
  }

  async function launch(projectId: string): Promise<RunStatus> {
    const entry = deps.registry.get(projectId);
    if (!entry) throw new HttpError(404, `No registered project ${projectId}`);
    const existing = records.get(projectId);
    if (existing && isLive(existing.status.state)) {
      throw new HttpError(409, "a run is already active for this project");
    }
    // Preflight BEFORE spawning — a refusal must leave nothing running.
    await preflightWorkgraph();

    // A successful review leaves a local result. Never inherit an automatic
    // publisher or background action from an old profile or the shell.
    const { finalization: _unused, ...config } =
      deps.registry.getLaunchConfig();
    const { args, env } = buildLaunchArgs(config);
    // A repo that cannot be read for its check still gets its run: the run
    // then behaves as it would have with no check known.
    const projectEnv = deps.projectEnv
      ? await deps.projectEnv(projectId).catch(() => ({}))
      : {};
    // The awaits above let a second launch in: look again before spawning.
    const raced = records.get(projectId);
    if (raced && isLive(raced.status.state)) {
      throw new HttpError(409, "a run is already active for this project");
    }
    // argv+env, no shell. Config env is spread OVER process.env — config wins
    // over ambient on purpose: the server's PATH and model credentials must
    // flow through,
    // but a configured WORKGRAPH_SUBAGENTS_EXECUTOR must beat a stray one.
    // The board's own NODE_ENV does not flow through (see piEnv).
    // stdin stays "pipe" and OPEN: RPC mode reads commands from it and
    // closing it may end the session. No prompt is ever sent — the
    // coordinator polls on session_start.
    const child = spawner(
      "pi",
      [
        "--mode",
        "rpc",
        "--extension",
        ACTIVITY_EXTENSION_PATH,
        "--extension",
        COORDINATOR_TOOLS_EXTENSION_PATH,
        "--extension",
        CONTROL_EXTENSION_PATH,
        ...args,
      ],
      {
        cwd: entry.path,
        env: piEnv({
          ...env,
          ...projectEnv,
          WORKGRAPH_FINALIZATION: "",
          WORKGRAPH_OUTCOME: "",
        }),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const record: RunRecord = {
      controls: new Map(),
      status: {
        projectId,
        state: "starting",
        startedAt: new Date().toISOString(),
        exitCode: null,
        error: null,
        activity: [],
      },
      child,
      spawnedAtMs: Date.now(),
      stdoutBuffer: "",
      decoder: new StringDecoder("utf8"),
      stderrTail: "",
      unparseableLines: 0,
      graceTimer: null,
      notifyTimer: null,
    };
    // Re-launch after a terminal state replaces the old record wholesale.
    records.set(projectId, record);
    wire(record, child);
    notifyStateChange(record);
    return snapshot(record);
  }

  async function stop(projectId: string): Promise<RunStatus> {
    const record = records.get(projectId);
    // Stopping a run that is not live is a no-op, not an error — DELETE is
    // idempotent and the client may race the child's own exit.
    if (!record || isTerminal(record.status.state)) return status(projectId);
    if (record.status.state !== "stopping") {
      record.status.state = "stopping";
      // SIGTERM first: pi's session_shutdown teardown releases workgraph
      // leases. Only escalate when the grace window expires.
      try {
        record.child?.kill("SIGTERM");
      } catch {
        // Already gone; the exit handler settles the state.
      }
      record.graceTimer = setTimeout(() => {
        record.graceTimer = null;
        // After this SIGKILL fallback, workgraph leases survive up to their
        // TTL (~5 min) — the lease cards stay "live" that long even though
        // the run reads "stopped". Phase 3 renders that honestly.
        try {
          record.child?.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }, STOP_GRACE_MS);
      record.graceTimer.unref?.();
      notifyStateChange(record);
    }
    return snapshot(record);
  }

  function disconnectControls(record: RunRecord): void {
    for (const [requestId, waiting] of record.controls) {
      clearTimeout(waiting.timer);
      waiting.resolve({
        requestId,
        warning:
          "The coordinator stopped before its worker confirmed cancellation.",
      });
    }
    record.controls.clear();
  }

  async function haltIssue(
    projectId: string,
    request: Omit<HaltCommand, "requestId">,
  ): Promise<{ warning: string | null }> {
    const record = records.get(projectId);
    if (
      !record ||
      !isLive(record.status.state) ||
      !record.status.controlsConnected ||
      !record.child?.stdin
    ) {
      return {
        warning:
          "The issue is halted, but its worker could not be contacted. It may still be running outside this coordinator.",
      };
    }
    const requestId = randomUUID();
    return new Promise<ControlReply>((resolve) => {
      const timer = setTimeout(() => {
        record.controls.delete(requestId);
        resolve({
          requestId,
          warning:
            "The issue is halted, but cancellation was not confirmed by the coordinator.",
        });
      }, 15_000);
      record.controls.set(requestId, { resolve, timer });
      const payload = Buffer.from(
        JSON.stringify({ ...request, requestId }),
      ).toString("base64url");
      try {
        record.child!.stdin!.write(
          JSON.stringify({
            id: requestId,
            type: "prompt",
            message: `/${HALT_COMMAND} ${payload}`,
          }) + "\n",
        );
      } catch {
        clearTimeout(timer);
        record.controls.delete(requestId);
        resolve({
          requestId,
          warning:
            "The issue is halted, but the coordinator connection closed before cancellation.",
        });
      }
    });
  }

  function status(projectId: string): RunStatus {
    const record = records.get(projectId);
    return record ? snapshot(record) : idleStatus(projectId);
  }

  /**
   * SIGKILL everything, synchronously — this runs inside process.on("exit")
   * where no timer can fire, so there is no grace window here (leases expire
   * by TTL; a server restart orphaning-then-killing a child is the correct
   * outcome). Returns the kill count for the shutdown log line, mirroring
   * the other child sweeps.
   */
  function killAll(): number {
    let count = 0;
    for (const record of records.values()) {
      disconnectControls(record);
      clearGrace(record);
      if (record.notifyTimer) {
        clearTimeout(record.notifyTimer);
        record.notifyTimer = null;
      }
      if (isLive(record.status.state)) {
        try {
          record.child?.kill("SIGKILL");
        } catch {
          // Already gone; nothing to do.
        }
        record.status.state = "stopped";
        count += 1;
      }
      record.child = null;
    }
    return count;
  }

  return { launch, stop, status, killAll, haltIssue };
}
