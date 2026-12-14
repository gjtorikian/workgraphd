/**
 * pi-workgraph's model tiers, as this UI reads and writes them.
 *
 * The table itself belongs to pi-workgraph: it lives under `workgraph.tiers`
 * in Pi's settings and pi-workgraph alone decides what a tier means at run
 * time. Everything here mirrors its rules (src/tiers.ts) so the Settings page
 * can show what a row will do before a run proves it: the role vocabulary,
 * the thinking levels, and how a `*` glob picks one model.
 */
import type { TierSpec, WorkgraphTiers } from "./types.ts";

export interface TierRole {
  id: string;
  label: string;
  hint: string;
}

/** The roles a run dispatches, in the order a run uses them. `scout` is
 * reserved upstream and not dispatched yet, so it gets no row — a table that
 * names it still round-trips (see `unknownRoles`). */
export const TIER_ROLES: readonly TierRole[] = [
  { id: "planner", label: "Planner", hint: "plans planned work and imports" },
  {
    id: "plan_critic",
    label: "Plan critic",
    hint: "optional second read of high-risk plans",
  },
  { id: "implementer", label: "Implementer", hint: "builds the change" },
  {
    id: "reviewer",
    label: "Reviewer",
    hint: "independent review; pick a different model than the implementer",
  },
  { id: "revision", label: "Revision", hint: "applies reviewer findings" },
  { id: "verifier", label: "Verifier", hint: "checks the accepted result" },
  {
    id: "finalizer",
    label: "Finalizer",
    hint: "delivery after verification (commit, PR)",
  },
];

/** pi-workgraph's accepted levels; anything else is dropped upstream. */
export const THINKING_LEVELS: readonly string[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface ModelRef {
  provider: string;
  id: string;
}

function qualified(model: ModelRef): string {
  return `${model.provider}/${model.id}`;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Every model whose `provider/id` (or bare id, for a spec without a slash)
 * matches the spec. */
export function matchModels<T extends ModelRef>(
  models: readonly T[],
  pattern: string,
): T[] {
  const spec = pattern.trim();
  if (!spec) return [];
  const re = globToRegExp(spec);
  const full = spec.includes("/");
  return models.filter((model) => re.test(full ? qualified(model) : model.id));
}

function versionTuple(id: string): number[] {
  return (id.match(/\d+/g) ?? []).map(Number);
}

function compareNewest(a: ModelRef, b: ModelRef): number {
  const ta = versionTuple(a.id);
  const tb = versionTuple(b.id);
  const shared = Math.min(ta.length, tb.length);
  for (let i = 0; i < shared; i++) {
    if (ta[i] !== tb[i]) return tb[i]! - ta[i]!;
  }
  // Same version prefix: the shorter id (an undated alias) wins, then by id.
  if (a.id.length !== b.id.length) return a.id.length - b.id.length;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export interface TierResolution {
  /** `provider/id` of the model the spec lands on; null when nothing matches. */
  model: string | null;
  /** How many installed models the spec matched. */
  matches: number;
}

/** Which installed model a spec resolves to: among several matches the newest
 * wins — highest version numbers in the id, shorter id on a tie. */
export function resolveTier(
  models: readonly ModelRef[],
  pattern: string,
): TierResolution {
  const matched = matchModels(models, pattern);
  const newest = [...matched].sort(compareNewest)[0];
  return { model: newest ? qualified(newest) : null, matches: matched.length };
}

/**
 * Family globs worth offering next to the concrete ids: the id with its
 * trailing version cut off, so a tier follows new releases on its own
 * (`anthropic/claude-opus-5-5` → `anthropic/claude-opus-*`). Only families
 * with a version to cut are offered.
 */
export function familyGlobs(models: readonly ModelRef[]): string[] {
  const out = new Set<string>();
  for (const model of models) {
    const family = model.id.replace(/-\d[\d.-]*$/, "");
    if (family && family !== model.id) {
      out.add(`${model.provider}/${family}-*`);
    }
  }
  return [...out].sort();
}

/**
 * Coerce an untrusted tier table (the settings file, or a request body) into
 * the shape this UI works with. Mirrors pi-workgraph's parser: a bare string
 * is a model, an entry without a model is dropped, an unknown thinking level
 * is dropped. Unknown ROLES are kept — the file is the user's, and a role
 * this UI has not heard of yet is not ours to delete.
 */
export function coerceTiers(raw: unknown): WorkgraphTiers {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const tiers: WorkgraphTiers = {};
  for (const [role, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") {
      if (value.trim()) tiers[role] = { model: value.trim() };
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.model !== "string" || !record.model.trim()) continue;
    const spec: TierSpec = { model: record.model.trim() };
    if (
      typeof record.thinking === "string" &&
      THINKING_LEVELS.includes(record.thinking)
    ) {
      spec.thinking = record.thinking;
    }
    tiers[role] = spec;
  }
  return tiers;
}

/** Roles in a table that the Settings page has no row for. They are shown
 * read-only and written back untouched. */
export function unknownRoles(tiers: WorkgraphTiers): string[] {
  const rows = new Set(TIER_ROLES.map((role) => role.id));
  return Object.keys(tiers)
    .filter((role) => !rows.has(role))
    .sort();
}

/** Why a table cannot be saved, or null. A thinking level with no model is
 * the one mistake the form can produce. */
export function tiersProblem(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return "tiers must be an object of role → { model, thinking }";
  }
  for (const [role, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return `${role}: expected { model, thinking }`;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.model !== "string" || !record.model.trim()) {
      return `${role}: choose a model, or clear the thinking level too`;
    }
    if (/\s/.test(record.model.trim())) {
      return `${role}: a model is one provider/id with no spaces`;
    }
    if (
      record.thinking !== undefined &&
      (typeof record.thinking !== "string" ||
        !THINKING_LEVELS.includes(record.thinking))
    ) {
      return `${role}: unknown thinking level "${String(record.thinking)}"`;
    }
  }
  return null;
}
