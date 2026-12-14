/**
 * Turn a stored `WorkgraphLaunchConfig` into the argv+env that starts a
 * coordinator with those settings.
 *
 * A pure builder — the UI never writes these values into a repo. Only
 * non-default values appear, so a config the user has not touched produces a
 * bare `pi`.
 *
 * Defaults are pi-workgraph's own (src/config.ts + README flag table):
 * lease TTL 300000 ms, heartbeat 60000 ms, poll 30000 ms, dispatch on,
 * in-session compat executor on, subagents bridge disabled.
 *
 * No model ever appears here. Which model plays which role is
 * `workgraph.tiers` in the user's Pi settings, which pi-workgraph reads on
 * its own at session start; a per-role model in this payload would outrank
 * that table and bring back the second source of truth this builder used to
 * be. Skills have no home in the tier table, so they still ride along.
 */
import type { WorkgraphLaunchConfig } from "../shared/types.ts";

export const DEFAULTS = {
  leaseTtlMs: 300_000,
  heartbeatMs: 60_000,
  pollMs: 30_000,
  dispatch: true,
  compatInSession: true,
} as const;

export const SUBAGENTS_ENV_VAR = "WORKGRAPH_SUBAGENTS_EXECUTOR";
/** pi-workgraph's plan gate: `required` parks each plan for a person,
 * `auto` lets it go straight on to be built. */
export const PLAN_APPROVAL_ENV_VAR = "WORKGRAPH_PLAN_APPROVAL";

/** pi-workgraph's per-role executor pins, as JSON. A value given here
 * replaces the pins in the user's Pi settings whole. */
export const EXECUTORS_ENV_VAR = "WORKGRAPH_EXECUTORS";
/** pi-workgraph's names for its two executors (its src/adapters). */
export const IN_SESSION_EXECUTOR = "in-session";
export const BRIDGE_EXECUTOR = "pi-subagents";

/** The executors a coordinator started with `config` has. */
export function offeredExecutors(config: WorkgraphLaunchConfig): string[] {
  const offered: string[] = [];
  if (config.compatInSession ?? DEFAULTS.compatInSession)
    offered.push(IN_SESSION_EXECUTOR);
  if (config.subagentsExecutor?.enabled) offered.push(BRIDGE_EXECUTOR);
  return offered;
}

/**
 * The environment that makes the user's executor pins fit this launch.
 *
 * Pi settings can pin a role to an executor: the planner to `in-session`,
 * which suits a session a person sits in. A coordinator started here can have
 * that executor turned off. pi-workgraph then refuses to select another one
 * and claims nothing, and it says why only on its error output. The card
 * waits in Ready and the board shows no reason.
 *
 * When this launch has one executor, each pinned role goes to that executor.
 * `pins` are the pins of the user's Pi settings for the repo
 * (server/piSettings.ts readExecutorPins). Nothing is sent when the pins fit
 * already, so the settings stay in force and an edit to them takes effect in
 * a coordinator that is already up.
 */
export function executorsEnv(
  config: WorkgraphLaunchConfig,
  pins: Readonly<Record<string, string>>,
): Record<string, string> {
  const offered = offeredExecutors(config);
  if (offered.length !== 1) return {};
  const only = offered[0]!;
  const roles = Object.keys(pins);
  if (roles.every((role) => pins[role] === only)) return {};
  return {
    [EXECUTORS_ENV_VAR]: JSON.stringify(
      Object.fromEntries(roles.map((role) => [role, only])),
    ),
  };
}

function numberFlag(
  out: string[],
  flag: string,
  value: number | undefined,
  fallback: number,
): void {
  if (value === undefined || !Number.isFinite(value) || value === fallback)
    return;
  out.push(`--${flag}=${Math.trunc(value)}`);
}

function boolFlag(
  out: string[],
  flag: string,
  value: boolean | undefined,
  fallback: boolean,
): void {
  if (value === undefined || value === fallback) return;
  out.push(`--${flag}=${value}`);
}

type BridgeOptions = NonNullable<
  NonNullable<WorkgraphLaunchConfig["subagentsExecutor"]>["options"]
>;

/**
 * Per-role skills, and nothing else. Read field by field rather than passed
 * through: a config stored before tiers moved to Pi's settings may still
 * carry `model`/`thinking`, and forwarding those would silently outrank the
 * tier table.
 */
export function skillOptions(
  options: BridgeOptions | undefined,
): BridgeOptions | undefined {
  const out: BridgeOptions = {};
  for (const [role, option] of Object.entries(options ?? {})) {
    const skills = (option?.skills ?? [])
      .map((skill) => (typeof skill === "string" ? skill.trim() : ""))
      .filter(Boolean);
    if (skills.length > 0) out[role as keyof BridgeOptions] = { skills };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The argv+env form of a launch. This is what the run manager spawns with
 * directly (`spawn("pi", ["--mode", "rpc", ...args], { env })`) — no shell
 * ever parses these values, so nothing here needs quoting.
 */
export function buildLaunchArgs(config: WorkgraphLaunchConfig): {
  args: string[];
  env: Record<string, string>;
} {
  const flags: string[] = [];
  numberFlag(
    flags,
    "workgraph-lease-ttl-ms",
    config.leaseTtlMs,
    DEFAULTS.leaseTtlMs,
  );
  numberFlag(
    flags,
    "workgraph-heartbeat-ms",
    config.heartbeatMs,
    DEFAULTS.heartbeatMs,
  );
  numberFlag(flags, "workgraph-poll-ms", config.pollMs, DEFAULTS.pollMs);
  boolFlag(flags, "workgraph-dispatch", config.dispatch, DEFAULTS.dispatch);
  boolFlag(
    flags,
    "workgraph-compat-in-session-executor",
    config.compatInSession,
    DEFAULTS.compatInSession,
  );

  const env: Record<string, string> = {
    // Every issue on this board is planned (server/workgraph.ts), and the
    // plan is there to guide the build, not to stop for a person. Left to
    // its default, pi-workgraph would park every card at its plan until
    // someone approved it in Pi, which this board has no control for.
    [PLAN_APPROVAL_ENV_VAR]: "auto",
  };
  if (config.finalization) {
    if (!config.subagentsExecutor?.enabled)
      throw new Error("Finalization requires the subagents executor.");
    if (!config.finalization.instructions?.trim())
      throw new Error("Finalization requires instructions.");
    const timeout = config.finalization.timeoutMs;
    if (
      timeout !== undefined &&
      (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)
    )
      throw new Error(
        "Finalization timeout must be a positive integer no greater than 2147483647 ms.",
      );
    env.WORKGRAPH_FINALIZATION = JSON.stringify(config.finalization);
  }
  const subagents = config.subagentsExecutor;
  if (subagents?.enabled) {
    // The bridge config is JSON, so it goes through the env var rather than
    // a flag — pi-workgraph reads it from the environment.
    const payload: Record<string, unknown> = { enabled: true };
    if (subagents.versionRange) payload.versionRange = subagents.versionRange;
    if (subagents.routes && Object.keys(subagents.routes).length > 0) {
      payload.routes = subagents.routes;
    }
    const options = skillOptions(subagents.options);
    if (options) payload.options = options;
    env[SUBAGENTS_ENV_VAR] = JSON.stringify(payload);
  }

  return { args: flags, env };
}
