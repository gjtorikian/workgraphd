import { describe, expect, it } from "vitest";
import {
  DEFAULT_DELIVER_TIMEOUT_MS,
  deliverInstructions,
  LEGACY_DELIVER_INSTRUCTIONS,
  LEGACY_PR_REVIEW_INSTRUCTIONS,
  type BoardSteps,
} from "../shared/steps.ts";
import type { WorkgraphLaunchConfig } from "../shared/types.ts";
import { HttpError } from "./httpError.ts";
import {
  applySteps,
  coerceStoredSteps,
  inSessionSteps,
  keepSteps,
  launchConfig,
  stepsView,
} from "./steps.ts";

const bridgeOn: WorkgraphLaunchConfig = {
  subagentsExecutor: { enabled: true },
};

function table(overrides: Partial<BoardSteps> = {}): BoardSteps {
  return {
    plan: { skills: [] },
    implement: { skills: [] },
    review: { skills: [] },
    revise: { skills: [] },
    deliver: {
      enabled: false,
      skills: [],
      extra: "",
      timeoutMs: DEFAULT_DELIVER_TIMEOUT_MS,
    },
    prReview: { skills: [], extra: "", auto: true },
    ...overrides,
  };
}

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);
    return (err as HttpError).message;
  }
  throw new Error("expected a refusal");
}

describe("stepsView", () => {
  it("shows every phase with no skills before anything is saved", () => {
    expect(stepsView({}, {})).toEqual({
      plan: { skills: [] },
      implement: { skills: [] },
      review: { skills: [] },
      revise: { skills: [] },
      deliver: {
        enabled: false,
        skills: [],
        extra: "",
        timeoutMs: DEFAULT_DELIVER_TIMEOUT_MS,
      },
      prReview: { skills: [], extra: "", auto: true },
      bridgeEnabled: false,
      inSession: [],
    });
  });

  it("reads each workflow phase's skills from its role in the launch config", () => {
    const view = stepsView(
      {
        subagentsExecutor: {
          enabled: true,
          options: {
            planner: { skills: ["research"] },
            implementer: { skills: ["tdd"] },
            reviewer: { skills: ["review"] },
            revision: { skills: ["tdd", "lint"] },
            finalizer: { skills: ["commit", "pr"] },
          },
        },
      },
      {},
    );
    expect(view.plan.skills).toEqual(["research"]);
    expect(view.implement.skills).toEqual(["tdd"]);
    expect(view.review.skills).toEqual(["review"]);
    expect(view.revise.skills).toEqual(["tdd", "lint"]);
    expect(view.deliver.skills).toEqual(["commit", "pr"]);
    expect(view.bridgeEnabled).toBe(true);
  });

  it("keeps Deliver's extra rule and deadline while it is switched off", () => {
    const view = stepsView(bridgeOn, {
      deliver: { extra: "Wait for the bot.", timeoutMs: 60_000 },
    });
    expect(view.deliver.enabled).toBe(false);
    expect(view.deliver.extra).toBe("Wait for the bot.");
    expect(view.deliver.timeoutMs).toBe(60_000);
  });

  // The upgrade path. A launch config from before this table held Deliver's
  // whole text. The board wrote that text, so none of it is a rule of the
  // human's and none of it may show up as their extra instructions.
  it("finds nothing extra in the text an older board wrote for Deliver", () => {
    const view = stepsView(
      {
        subagentsExecutor: {
          enabled: true,
          options: { finalizer: { skills: ["commit", "pr", "babysit"] } },
        },
        finalization: {
          instructions: LEGACY_DELIVER_INSTRUCTIONS,
          timeoutMs: 3_600_000,
        },
      },
      {},
    );
    expect(view.deliver).toEqual({
      enabled: true,
      skills: ["commit", "pr", "babysit"],
      extra: "",
      timeoutMs: 3_600_000,
    });
  });

  it("finds nothing extra in the text this board wrote at the last save", () => {
    const skills = ["commit", "pr"];
    const view = stepsView(
      {
        subagentsExecutor: {
          enabled: true,
          options: { finalizer: { skills } },
        },
        finalization: {
          instructions: deliverInstructions({ skills, extra: "" }),
        },
      },
      {},
    );
    expect(view.deliver.extra).toBe("");
  });

  it("keeps text a person wrote for Deliver, whole, as its extra rule", () => {
    const view = stepsView(
      { ...bridgeOn, finalization: { instructions: "Open a PR my way.\r\n" } },
      {},
    );
    expect(view.deliver.extra).toBe("Open a PR my way.");
  });
});

describe("inSessionSteps", () => {
  const both: WorkgraphLaunchConfig = {
    subagentsExecutor: { enabled: true },
  };
  const repos: { name: string; pins: Record<string, string> }[] = [
    { name: "api", pins: { planner: "in-session" } },
    { name: "web", pins: { planner: "pi-subagents" } },
    { name: "docs", pins: { planner: "in-session", reviewer: "in-session" } },
    { name: "cli", pins: {} },
  ];

  it("names the repos whose settings keep a phase in the session", () => {
    expect(inSessionSteps(both, repos)).toEqual([
      { id: "plan", repos: ["api", "docs"] },
      { id: "review", repos: ["docs"] },
    ]);
  });

  it("says nothing when no repo pins a phase to the session", () => {
    expect(inSessionSteps(both, [repos[1]!, repos[3]!])).toEqual([]);
  });

  // The launch moves each pin to the one executor it has
  // (server/launch.ts executorsEnv), so the skills do reach the phase.
  it("says nothing when the coordinator has only the bridge", () => {
    expect(
      inSessionSteps(
        { compatInSession: false, subagentsExecutor: { enabled: true } },
        repos,
      ),
    ).toEqual([]);
  });

  // The page already says that the bridge is off.
  it("says nothing when the bridge is off", () => {
    expect(inSessionSteps({}, repos)).toEqual([]);
  });

  it("ignores a pin on a role that has no row", () => {
    expect(
      inSessionSteps(both, [
        { name: "api", pins: { plan_critic: "in-session" } },
      ]),
    ).toEqual([]);
  });
});

describe("launchConfig", () => {
  it("is the stored config when Deliver is off", () => {
    const stored: WorkgraphLaunchConfig = { ...bridgeOn, pollMs: 5_000 };
    expect(launchConfig(stored, {})).toEqual(stored);
  });

  // A run must never start on wording an older board saved: the stored text
  // is replaced by what the board writes today.
  it("writes Deliver's instructions fresh from its skills and extra rule", () => {
    const config = launchConfig(
      {
        pollMs: 5_000,
        subagentsExecutor: {
          enabled: true,
          options: { finalizer: { skills: ["commit", "pr"] } },
        },
        finalization: { instructions: "stale", timeoutMs: 120_000 },
      },
      { deliver: { extra: "Wait for the bot." } },
    );
    expect(config.pollMs).toBe(5_000);
    expect(config.finalization).toEqual({
      instructions: deliverInstructions({
        skills: ["commit", "pr"],
        extra: "Wait for the bot.",
      }),
      timeoutMs: 120_000,
    });
  });

  it("drops the older board's own text on the way to a run", () => {
    const config = launchConfig(
      {
        ...bridgeOn,
        finalization: { instructions: LEGACY_DELIVER_INSTRUCTIONS },
      },
      {},
    );
    expect(config.finalization?.instructions).toBe(
      deliverInstructions({ skills: [], extra: "" }),
    );
  });
});

describe("applySteps", () => {
  it("puts each phase's skills on the role that does it", () => {
    const { defaults } = applySteps(
      bridgeOn,
      table({
        plan: { skills: ["research"] },
        implement: { skills: ["tdd"] },
        review: { skills: [" review "] },
        revise: { skills: ["tdd", "tdd"] },
      }),
    );
    expect(defaults.subagentsExecutor).toEqual({
      enabled: true,
      options: {
        planner: { skills: ["research"] },
        implementer: { skills: ["tdd"] },
        reviewer: { skills: ["review"] },
        revision: { skills: ["tdd"] },
      },
    });
  });

  it("puts an enabled Deliver where a launch reads it", () => {
    const { defaults, stored } = applySteps(
      bridgeOn,
      table({
        deliver: {
          enabled: true,
          skills: ["commit", " pr "],
          extra: "  Wait for the bot.  ",
          timeoutMs: 120_000,
        },
      }),
    );
    expect(defaults.finalization).toEqual({
      instructions: deliverInstructions({
        skills: ["commit", "pr"],
        extra: "Wait for the bot.",
      }),
      timeoutMs: 120_000,
    });
    expect(defaults.subagentsExecutor).toEqual({
      enabled: true,
      options: { finalizer: { skills: ["commit", "pr"] } },
    });
    expect(stored.deliver).toEqual({
      extra: "Wait for the bot.",
      timeoutMs: 120_000,
    });
  });

  it("removes finalization when Deliver is off, and keeps what it was told", () => {
    const before: WorkgraphLaunchConfig = {
      ...bridgeOn,
      finalization: { instructions: "anything" },
    };
    const { defaults, stored } = applySteps(
      before,
      table({
        deliver: {
          enabled: false,
          skills: ["pr"],
          extra: "Wait for the bot.",
          timeoutMs: 120_000,
        },
      }),
    );
    expect(defaults.finalization).toBeUndefined();
    // And it all comes back on the next read.
    expect(stepsView(defaults, stored).deliver).toEqual({
      enabled: false,
      skills: ["pr"],
      extra: "Wait for the bot.",
      timeoutMs: 120_000,
    });
  });

  it("leaves the rest of the launch config alone", () => {
    const before: WorkgraphLaunchConfig = {
      dispatch: false,
      pollMs: 5_000,
      subagentsExecutor: {
        enabled: true,
        versionRange: "0.84",
        routes: { planned: { planner: "planner" } },
        options: {
          reviewer: { skills: ["old"] },
          finalizer: { skills: ["old"] },
        },
      },
    };
    const { defaults } = applySteps(before, table());
    expect(defaults).toEqual({
      dispatch: false,
      pollMs: 5_000,
      subagentsExecutor: {
        enabled: true,
        versionRange: "0.84",
        routes: { planned: { planner: "planner" } },
      },
    });
  });

  // The Plan row came after the others. A table saved by a client from
  // before it has no such row, and that is not a request to empty it.
  it("keeps the planner's skills for a client that does not send Plan", () => {
    const { plan: _unknown, ...older } = table({
      implement: { skills: ["tdd"] },
    });
    const { defaults } = applySteps(
      {
        subagentsExecutor: {
          enabled: true,
          options: { planner: { skills: ["research"] } },
        },
      },
      older,
    );
    expect(defaults.subagentsExecutor?.options).toEqual({
      planner: { skills: ["research"] },
      implementer: { skills: ["tdd"] },
    });
  });

  it("empties the planner's skills when the Plan row is sent empty", () => {
    const { defaults } = applySteps(
      {
        subagentsExecutor: {
          enabled: true,
          options: { planner: { skills: ["research"] } },
        },
      },
      table(),
    );
    expect(defaults.subagentsExecutor).toEqual({ enabled: true });
  });

  it("saves skills while the bridge is off, without switching it on", () => {
    const { defaults } = applySteps(
      {},
      table({ implement: { skills: ["tdd"] } }),
    );
    expect(defaults.subagentsExecutor).toEqual({
      enabled: false,
      options: { implementer: { skills: ["tdd"] } },
    });
  });

  it("does not store an empty PR review row", () => {
    const { stored } = applySteps({}, table());
    expect(stored.prReview).toBeUndefined();
  });

  it("stores PR review once it has a skill or an extra rule", () => {
    const { stored } = applySteps(
      {},
      table({
        prReview: { skills: ["review"], extra: " Be brief. ", auto: true },
      }),
    );
    expect(stored.prReview).toEqual({ skills: ["review"], extra: "Be brief." });
    expect(stepsView({}, stored).prReview).toEqual({
      skills: ["review"],
      extra: "Be brief.",
      auto: true,
    });
  });

  // Reviews start by themselves unless someone says otherwise, so only the
  // "no" is worth a place in the file.
  it("stores automatic review only when it is switched off", () => {
    const off = applySteps(
      {},
      table({ prReview: { skills: [], extra: "", auto: false } }),
    ).stored;
    expect(off.prReview).toEqual({ skills: [], extra: "", auto: false });
    expect(stepsView({}, off).prReview.auto).toBe(false);
    expect(stepsView({}, coerceStoredSteps(off)).prReview.auto).toBe(false);
  });

  it("leaves automatic review on for a client that does not send it", () => {
    const { stored } = applySteps(
      {},
      { ...table(), prReview: { skills: ["review"], extra: "" } },
    );
    expect(stepsView({}, stored).prReview.auto).toBe(true);
  });

  it("refuses Deliver without the bridge, and says where the bridge is", () => {
    const message = refusal(() =>
      applySteps(
        {},
        table({
          deliver: { enabled: true, skills: [], extra: "", timeoutMs: 60_000 },
        }),
      ),
    );
    expect(message).toMatch(/subagents bridge/);
    expect(message).toMatch(/Run options/);
  });

  it("lets Deliver run with no skills and nothing extra", () => {
    const { defaults } = applySteps(
      bridgeOn,
      table({
        deliver: { enabled: true, skills: [], extra: "", timeoutMs: 60_000 },
      }),
    );
    expect(defaults.finalization?.instructions).toBe(
      deliverInstructions({ skills: [], extra: "" }),
    );
  });

  it("refuses a timeout that is not a whole number of milliseconds", () => {
    for (const timeoutMs of [0, -5, 1.5, 3_000_000_000]) {
      expect(
        refusal(() =>
          applySteps(
            bridgeOn,
            table({
              deliver: { enabled: false, skills: [], extra: "", timeoutMs },
            }),
          ),
        ),
      ).toMatch(/timeout/);
    }
  });

  it("refuses extra instructions that are not text", () => {
    expect(
      refusal(() =>
        applySteps({}, { ...table(), prReview: { skills: [], extra: 7 } }),
      ),
    ).toMatch(/PR review's extra instructions/);
  });

  // A row left out would otherwise read as "no skills" and wipe that phase.
  it("refuses a table with a row missing", () => {
    const { revise: _left, ...partial } = table();
    expect(refusal(() => applySteps({}, partial))).toMatch(/Revise/);
    expect(refusal(() => applySteps({}, "nope"))).toMatch(/object/);
  });
});

describe("keepSteps", () => {
  const stored: WorkgraphLaunchConfig = {
    subagentsExecutor: {
      enabled: true,
      options: {
        reviewer: { skills: ["review"] },
        finalizer: { skills: ["commit", "pr"] },
      },
    },
    finalization: { instructions: "Open a PR", timeoutMs: 60_000 },
  };

  // Run options saves a whole config from a form that shows no step.
  // Whatever it sends for a step must not win.
  it("ignores what the request says about Deliver and step skills", () => {
    const config = keepSteps(stored, {
      pollMs: 5_000,
      subagentsExecutor: {
        enabled: true,
        options: {
          planner: { skills: ["research"] },
          implementer: { skills: ["sneaking-in"] },
          finalizer: { skills: ["something-else"] },
        },
      },
      finalization: { instructions: "stale text" },
    });
    expect(config.pollMs).toBe(5_000);
    expect(config.finalization).toEqual(stored.finalization);
    expect(config.subagentsExecutor?.options).toEqual({
      reviewer: { skills: ["review"] },
      finalizer: { skills: ["commit", "pr"] },
    });
  });

  it("does not bring Deliver back when the request left it out", () => {
    const config = keepSteps(
      { subagentsExecutor: { enabled: true } },
      {
        subagentsExecutor: { enabled: true },
        finalization: { instructions: "sneaking in" },
      },
    );
    expect(config.finalization).toBeUndefined();
  });

  it("will not let the bridge be switched off underneath Deliver", () => {
    const message = refusal(() =>
      keepSteps(stored, { subagentsExecutor: { enabled: false } }),
    );
    expect(message).toMatch(/Steps/);
  });
});

describe("coerceStoredSteps", () => {
  it("drops anything unreadable, row by row", () => {
    expect(
      coerceStoredSteps({
        deliver: { extra: 7 },
        prReview: { skills: ["review", 3], extra: "Be brief." },
        somethingElse: true,
      }),
    ).toEqual({ prReview: { skills: ["review"], extra: "Be brief." } });
    expect(coerceStoredSteps(null)).toEqual({});
    expect(coerceStoredSteps([])).toEqual({});
  });

  // Rows saved when every step had its whole text in a box.
  it("reads the older shape, keeping only what a person wrote", () => {
    expect(
      coerceStoredSteps({
        deliver: { instructions: LEGACY_DELIVER_INSTRUCTIONS, timeoutMs: 9 },
        babysit: { skills: ["babysit"], instructions: "Watch {pr}." },
        review: {
          skills: ["review"],
          instructions: LEGACY_PR_REVIEW_INSTRUCTIONS,
        },
      }),
    ).toEqual({
      deliver: { extra: "", timeoutMs: 9 },
      prReview: { skills: ["review"], extra: "" },
    });
    expect(
      coerceStoredSteps({
        deliver: { instructions: "Ship it my way" },
        review: { skills: [], instructions: "Only look at tests." },
      }),
    ).toEqual({
      deliver: { extra: "Ship it my way" },
      prReview: { skills: [], extra: "Only look at tests." },
    });
  });
});
