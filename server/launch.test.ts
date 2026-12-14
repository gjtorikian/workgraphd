import { describe, expect, it } from "vitest";
import type { WorkgraphLaunchConfig } from "../shared/types.ts";
import {
  buildLaunchArgs,
  DEFAULTS,
  executorsEnv,
  offeredExecutors,
} from "./launch.ts";

describe("buildLaunchArgs", () => {
  // An untouched config sends no flags: every default is pi-workgraph's own.
  // The one thing the board always says is that plans do not wait.
  it("sends no flags for an untouched config, and only the plan setting", () => {
    expect(buildLaunchArgs({})).toEqual({
      args: [],
      env: { WORKGRAPH_PLAN_APPROVAL: "auto" },
    });
  });

  it("omits values that equal pi-workgraph's own defaults", () => {
    const config: WorkgraphLaunchConfig = {
      leaseTtlMs: DEFAULTS.leaseTtlMs,
      heartbeatMs: DEFAULTS.heartbeatMs,
      pollMs: DEFAULTS.pollMs,
      dispatch: DEFAULTS.dispatch,
      compatInSession: DEFAULTS.compatInSession,
    };
    expect(buildLaunchArgs(config).args).toEqual([]);
  });

  it("emits one argv token per non-default flag, in stable order", () => {
    const { args } = buildLaunchArgs({
      leaseTtlMs: 600_000,
      heartbeatMs: 30_000,
      pollMs: 15_000,
      dispatch: false,
      compatInSession: false,
    });
    expect(args).toEqual([
      "--workgraph-lease-ttl-ms=600000",
      "--workgraph-heartbeat-ms=30000",
      "--workgraph-poll-ms=15000",
      "--workgraph-dispatch=false",
      "--workgraph-compat-in-session-executor=false",
    ]);
  });

  it("ignores a non-finite timer rather than emitting NaN", () => {
    expect(buildLaunchArgs({ leaseTtlMs: Number.NaN }).args).toEqual([]);
  });

  it("truncates a fractional millisecond value", () => {
    expect(buildLaunchArgs({ pollMs: 15_000.7 }).args).toEqual([
      "--workgraph-poll-ms=15000",
    ]);
  });

  it("puts the subagents bridge in env, UNQUOTED — no shell parses argv", () => {
    const { args, env } = buildLaunchArgs({
      subagentsExecutor: {
        enabled: true,
        routes: { reviewed: { implementer: "builder" } },
      },
    });
    expect(args).toEqual([]);
    expect(env.WORKGRAPH_SUBAGENTS_EXECUTOR).toBe(
      '{"enabled":true,"routes":{"reviewed":{"implementer":"builder"}}}',
    );
  });

  it("sends no bridge when the bridge is disabled", () => {
    expect(
      buildLaunchArgs({ subagentsExecutor: { enabled: false } }).env,
    ).toEqual({ WORKGRAPH_PLAN_APPROVAL: "auto" });
  });

  // Every issue is planned, so a plan that waited for a person would stop
  // every card. Whatever else is configured, plans go straight on.
  it("always tells the coordinator not to wait for plan approval", () => {
    expect(buildLaunchArgs({}).env.WORKGRAPH_PLAN_APPROVAL).toBe("auto");
    expect(
      buildLaunchArgs({
        subagentsExecutor: { enabled: true },
        finalization: { instructions: "deliver it" },
      }).env.WORKGRAPH_PLAN_APPROVAL,
    ).toBe("auto");
  });

  it("carries a versionRange when one is set", () => {
    const { env } = buildLaunchArgs({
      subagentsExecutor: { enabled: true, versionRange: ">=0.4.0" },
    });
    expect(JSON.parse(env.WORKGRAPH_SUBAGENTS_EXECUTOR!)).toEqual({
      enabled: true,
      versionRange: ">=0.4.0",
    });
  });

  it("drops an empty routes object rather than emitting `routes:{}`", () => {
    const { env } = buildLaunchArgs({
      subagentsExecutor: { enabled: true, routes: {} },
    });
    expect(env.WORKGRAPH_SUBAGENTS_EXECUTOR).toBe('{"enabled":true}');
  });
});

describe("workflow customization", () => {
  // Models are workgraph.tiers in Pi's settings. A per-role model in this
  // payload outranks that table inside pi-workgraph, so a config stored before
  // the move must not leak one through.
  it("never forwards a model or thinking level, even from a stored config", () => {
    const stored = {
      planner: { model: "provider/planning-model", thinking: "high" },
      finalizer: { model: "provider/delivery-model", skills: [" pr ", ""] },
    } as never;
    const { env } = buildLaunchArgs({
      subagentsExecutor: { enabled: true, options: stored },
    });
    expect(JSON.parse(env.WORKGRAPH_SUBAGENTS_EXECUTOR!)).toEqual({
      enabled: true,
      options: { finalizer: { skills: ["pr"] } },
    });
  });

  it("omits options entirely when no role has skills", () => {
    const { env } = buildLaunchArgs({
      subagentsExecutor: {
        enabled: true,
        options: { planner: { skills: [] } },
      },
    });
    expect(env.WORKGRAPH_SUBAGENTS_EXECUTOR).toBe('{"enabled":true}');
  });

  it("transports skill names and opaque finalization instructions", () => {
    const finalization = {
      instructions: "Export verified results to our tracker",
      timeoutMs: 42000,
    };
    const options = { finalizer: { skills: ["our-exporter"] } };
    const { env } = buildLaunchArgs({
      subagentsExecutor: { enabled: true, options },
      finalization,
    });
    expect(JSON.parse(env.WORKGRAPH_SUBAGENTS_EXECUTOR!).options).toEqual(
      options,
    );
    expect(JSON.parse(env.WORKGRAPH_FINALIZATION!)).toEqual(finalization);
    expect(() => buildLaunchArgs({ finalization })).toThrow(
      "requires the subagents",
    );
  });
});

describe("offeredExecutors", () => {
  it("has the in-session executor unless it is turned off", () => {
    expect(offeredExecutors({})).toEqual(["in-session"]);
    expect(offeredExecutors({ compatInSession: false })).toEqual([]);
  });

  it("has the bridge when the bridge is on", () => {
    expect(
      offeredExecutors({
        compatInSession: false,
        subagentsExecutor: { enabled: true },
      }),
    ).toEqual(["pi-subagents"]);
    expect(offeredExecutors({ subagentsExecutor: { enabled: true } })).toEqual([
      "in-session",
      "pi-subagents",
    ]);
  });
});

// Found on 2026-12-04: Pi settings pinned the planner to `in-session`, the
// board started each coordinator with that executor off, and a planned card
// waited in Ready for 22 hours. pi-workgraph gave the reason only on its
// error output.
describe("executorsEnv", () => {
  const bridgeOnly: WorkgraphLaunchConfig = {
    compatInSession: false,
    subagentsExecutor: { enabled: true },
  };

  it("moves a role pinned to an executor this launch does not have", () => {
    const env = executorsEnv(bridgeOnly, {
      planner: "in-session",
      implementer: "pi-subagents",
      reviewer: "pi-subagents",
    });
    expect(JSON.parse(env.WORKGRAPH_EXECUTORS!)).toEqual({
      planner: "pi-subagents",
      implementer: "pi-subagents",
      reviewer: "pi-subagents",
    });
  });

  it("pins no role that the settings leave free", () => {
    const env = executorsEnv(bridgeOnly, { planner: "in-session" });
    expect(JSON.parse(env.WORKGRAPH_EXECUTORS!)).toEqual({
      planner: "pi-subagents",
    });
  });

  it("sends nothing when the pins fit, so the settings stay in force", () => {
    expect(executorsEnv(bridgeOnly, {})).toEqual({});
    expect(
      executorsEnv(bridgeOnly, {
        planner: "pi-subagents",
        implementer: "pi-subagents",
      }),
    ).toEqual({});
  });

  it("moves a bridge pin when only the in-session executor runs", () => {
    const env = executorsEnv({}, { implementer: "pi-subagents" });
    expect(JSON.parse(env.WORKGRAPH_EXECUTORS!)).toEqual({
      implementer: "in-session",
    });
  });

  it("leaves the pins alone when both executors run, or none", () => {
    const pins = { planner: "in-session", implementer: "pi-subagents" };
    expect(
      executorsEnv({ subagentsExecutor: { enabled: true } }, pins),
    ).toEqual({});
    expect(executorsEnv({ compatInSession: false }, pins)).toEqual({});
  });
});
