import { describe, expect, it } from "vitest";
import {
  coerceTiers,
  familyGlobs,
  matchModels,
  resolveTier,
  tiersProblem,
  unknownRoles,
} from "./tiers.ts";

const MODELS = [
  { provider: "anthropic", id: "claude-opus-4-7" },
  { provider: "anthropic", id: "claude-opus-5" },
  { provider: "anthropic", id: "claude-opus-5-20260101" },
  { provider: "anthropic", id: "claude-sonnet-5" },
  { provider: "openai-codex", id: "gpt-6-astra" },
];

describe("resolveTier", () => {
  it("picks the highest version among several glob matches", () => {
    expect(resolveTier(MODELS, "anthropic/claude-opus-*")).toEqual({
      model: "anthropic/claude-opus-5",
      matches: 3,
    });
  });

  // Same version tuple prefix: pi-workgraph prefers the undated alias.
  it("prefers the shorter id when versions tie", () => {
    const tied = [
      { provider: "anthropic", id: "claude-opus-5-20260101" },
      { provider: "anthropic", id: "claude-opus-5" },
    ];
    expect(resolveTier(tied, "anthropic/claude-opus-5*").model).toBe(
      "anthropic/claude-opus-5",
    );
  });

  it("matches an exact id as itself", () => {
    expect(resolveTier(MODELS, "openai-codex/gpt-6-astra")).toEqual({
      model: "openai-codex/gpt-6-astra",
      matches: 1,
    });
  });

  it("reports no model when the spec matches nothing", () => {
    expect(resolveTier(MODELS, "anthropic/claude-haiku-*")).toEqual({
      model: null,
      matches: 0,
    });
  });

  // A dot in an id is a literal, not "any character".
  it("treats regex metacharacters in a spec literally", () => {
    const models = [
      { provider: "p", id: "gpt-5.6-sol" },
      { provider: "p", id: "gpt-5x6-sol" },
    ];
    expect(matchModels(models, "p/gpt-5.6-*")).toEqual([models[0]]);
  });

  it("matches a spec without a provider against the bare id", () => {
    expect(resolveTier(MODELS, "claude-sonnet-*").model).toBe(
      "anthropic/claude-sonnet-5",
    );
  });

  it("matches nothing for a blank spec", () => {
    expect(resolveTier(MODELS, "  ").matches).toBe(0);
  });
});

describe("familyGlobs", () => {
  it("offers one glob per versioned family and skips unversioned ids", () => {
    expect(familyGlobs(MODELS)).toEqual([
      "anthropic/claude-opus-*",
      "anthropic/claude-sonnet-*",
    ]);
  });
});

describe("coerceTiers", () => {
  it("accepts a bare model string and a full spec", () => {
    expect(
      coerceTiers({
        planner: " anthropic/claude-opus-* ",
        implementer: { model: "anthropic/claude-sonnet-*", thinking: "medium" },
      }),
    ).toEqual({
      planner: { model: "anthropic/claude-opus-*" },
      implementer: { model: "anthropic/claude-sonnet-*", thinking: "medium" },
    });
  });

  it("drops entries without a model and unknown thinking levels", () => {
    expect(
      coerceTiers({
        planner: { thinking: "high" },
        reviewer: { model: "a/b", thinking: "enormous" },
        revision: 7,
      }),
    ).toEqual({ reviewer: { model: "a/b" } });
  });

  // The file is the user's: a role this UI has no row for must survive a save.
  it("keeps roles the page has no row for", () => {
    const tiers = coerceTiers({ scout: "anthropic/claude-haiku-*" });
    expect(tiers).toEqual({ scout: { model: "anthropic/claude-haiku-*" } });
    expect(unknownRoles(tiers)).toEqual(["scout"]);
  });

  it("reads anything that is not an object as an empty table", () => {
    expect(coerceTiers("opusplan")).toEqual({});
    expect(coerceTiers(null)).toEqual({});
    expect(coerceTiers([])).toEqual({});
  });
});

describe("tiersProblem", () => {
  it("accepts a valid table, including an empty one", () => {
    expect(tiersProblem({})).toBeNull();
    expect(
      tiersProblem({ planner: { model: "a/b-*", thinking: "high" } }),
    ).toBeNull();
  });

  it("refuses a thinking level without a model", () => {
    expect(tiersProblem({ planner: { model: " ", thinking: "high" } })).toMatch(
      /planner: choose a model/,
    );
  });

  it("refuses an unknown thinking level rather than dropping it silently", () => {
    expect(
      tiersProblem({ planner: { model: "a/b", thinking: "enormous" } }),
    ).toMatch(/unknown thinking level/);
  });

  it("refuses a model with whitespace in it", () => {
    expect(tiersProblem({ planner: { model: "a/b c/d" } })).toMatch(
      /no spaces/,
    );
  });

  it("refuses a body that is not a table", () => {
    expect(tiersProblem(undefined)).toMatch(/must be an object/);
    expect(tiersProblem({ planner: "a/b" })).toMatch(/planner: expected/);
  });
});
