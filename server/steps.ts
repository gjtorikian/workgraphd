/**
 * The steps table, as stored and as shown.
 *
 * The table has three homes, and this module is the one place that knows
 * them. The skills of a phase pi-workgraph runs (Plan, Implement, Review,
 * Revise, Deliver) are that role's skills in the launch config, because that
 * is where a launch reads them. Whether Deliver runs, and for how long, is the
 * launch config's `finalization`. What belongs to this board alone (Deliver's
 * extra instructions, and the whole PR review step) is stored beside it.
 *
 * No step's instructions are stored. The board writes them (shared/steps.ts)
 * from the skills and the extra text each time they are needed, so they
 * follow the board as its wording improves.
 */
import {
  cleanSkills,
  DEFAULT_DELIVER_TIMEOUT_MS,
  deliverInstructions,
  LEGACY_DELIVER_INSTRUCTIONS,
  LEGACY_PR_REVIEW_INSTRUCTIONS,
  MAX_DELIVER_TIMEOUT_MS,
  MAX_STEP_EXTRA,
  ROLE_STEPS,
  type InSessionStep,
  type PrReviewStep,
  type StepConfig,
  type StepsView,
  type StepWithExtra,
} from "../shared/steps.ts";
import type { WorkgraphLaunchConfig } from "../shared/types.ts";
import { HttpError } from "./httpError.ts";
import {
  BRIDGE_EXECUTOR,
  IN_SESSION_EXECUTOR,
  offeredExecutors,
} from "./launch.ts";

/** What the registry keeps for steps. A PR review row that is still its
 * default (no skills, nothing extra, starting by itself) is not stored, and
 * `auto` is written only to switch it off. Deliver's deadline is kept here as
 * well as in the launch config, so it survives Deliver being switched off. */
export interface StoredSteps {
  deliver?: { extra: string; timeoutMs?: number };
  prReview?: StepWithExtra & { auto?: false };
}

type BridgeOptions = NonNullable<
  NonNullable<WorkgraphLaunchConfig["subagentsExecutor"]>["options"]
>;

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function validTimeout(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_DELIVER_TIMEOUT_MS
  );
}

/**
 * Text from when a step's whole instructions were editable. What the board
 * itself wrote is dropped, because the board writes it again on its own.
 * Anything else was the human's, and is kept whole as the step's extra
 * instructions so no rule of theirs is lost.
 */
function legacyExtra(text: string, boardText: readonly string[]): string {
  const written = text.replace(/\r\n/g, "\n").trim();
  return boardText.some((known) => known.trim() === written)
    ? ""
    : written.slice(0, MAX_STEP_EXTRA);
}

/** Rebuild stored steps defensively: anything unreadable falls back to the
 * default for that row instead of failing the whole registry load. Rows saved
 * in the older shape (whole instructions per step) are read into this one. */
export function coerceStoredSteps(value: unknown): StoredSteps {
  const raw = asObject(value);
  if (!raw) return {};
  const out: StoredSteps = {};

  const deliver = asObject(raw.deliver);
  if (deliver) {
    const extra =
      typeof deliver.extra === "string"
        ? deliver.extra.slice(0, MAX_STEP_EXTRA)
        : typeof deliver.instructions === "string"
          ? legacyExtra(deliver.instructions, [LEGACY_DELIVER_INSTRUCTIONS])
          : undefined;
    if (extra !== undefined) {
      out.deliver = {
        extra,
        ...(validTimeout(deliver.timeoutMs)
          ? { timeoutMs: deliver.timeoutMs }
          : {}),
      };
    }
  }

  // `review` is the older name of the pull request review step.
  const current = asObject(raw.prReview);
  const older = asObject(raw.review);
  const prReview: StoredSteps["prReview"] =
    current && typeof current.extra === "string"
      ? {
          skills: cleanSkills(current.skills),
          extra: current.extra.slice(0, MAX_STEP_EXTRA),
          ...(current.auto === false ? { auto: false as const } : {}),
        }
      : older && typeof older.instructions === "string"
        ? {
            skills: cleanSkills(older.skills),
            extra: legacyExtra(older.instructions, [
              LEGACY_PR_REVIEW_INSTRUCTIONS,
            ]),
          }
        : undefined;
  if (prReview && isStored(prReview)) out.prReview = prReview;
  return out;
}

/** False for a PR review row that says nothing its default does not. */
function isStored(step: NonNullable<StoredSteps["prReview"]>): boolean {
  return step.skills.length > 0 || step.extra !== "" || step.auto === false;
}

function prReviewView(stored: StoredSteps): PrReviewStep {
  return {
    skills: stored.prReview?.skills ?? [],
    extra: stored.prReview?.extra ?? "",
    auto: stored.prReview?.auto !== false,
  };
}

/**
 * The phases that Pi's settings keep away from the bridge, per repo.
 *
 * Pi's `executors` setting can pin a role to `in-session`. A coordinator that
 * has both executors then runs that phase in its own session, and the skills
 * of the phase's row go nowhere. The page says so, because a row that is
 * saved and not used looks the same as one that works.
 *
 * A coordinator with one executor is not listed. With only the bridge, the
 * launch moves each pin to it (server/launch.ts executorsEnv). With only the
 * session, the page already says that the bridge is off.
 */
export function inSessionSteps(
  config: WorkgraphLaunchConfig,
  repos: readonly { name: string; pins: Readonly<Record<string, string>> }[],
): InSessionStep[] {
  const offered = offeredExecutors(config);
  if (
    !offered.includes(IN_SESSION_EXECUTOR) ||
    !offered.includes(BRIDGE_EXECUTOR)
  )
    return [];
  return ROLE_STEPS.flatMap(({ id, role }) => {
    const names = repos
      .filter((repo) => repo.pins[role] === IN_SESSION_EXECUTOR)
      .map((repo) => repo.name);
    return names.length > 0 ? [{ id, repos: names }] : [];
  });
}

/** The table the Settings page shows, and what the board acts on. */
export function stepsView(
  defaults: WorkgraphLaunchConfig,
  stored: StoredSteps,
  inSession: InSessionStep[] = [],
): StepsView {
  const finalization = defaults.finalization;
  const options = defaults.subagentsExecutor?.options;
  const skillsOf = (role: keyof BridgeOptions): StepConfig => ({
    skills: cleanSkills(options?.[role]?.skills),
  });
  const deliver = skillsOf("finalizer");
  // A launch config from before the steps table kept Deliver's whole text,
  // and nothing was stored beside it.
  const extra = stored.deliver
    ? stored.deliver.extra
    : legacyExtra(finalization?.instructions ?? "", [
        LEGACY_DELIVER_INSTRUCTIONS,
        deliverInstructions({ skills: deliver.skills, extra: "" }),
      ]);
  return {
    plan: skillsOf("planner"),
    implement: skillsOf("implementer"),
    review: skillsOf("reviewer"),
    revise: skillsOf("revision"),
    deliver: {
      ...deliver,
      extra,
      enabled: !!finalization,
      timeoutMs:
        finalization?.timeoutMs ??
        stored.deliver?.timeoutMs ??
        DEFAULT_DELIVER_TIMEOUT_MS,
    },
    prReview: prReviewView(stored),
    bridgeEnabled: defaults.subagentsExecutor?.enabled === true,
    inSession,
  };
}

/**
 * The config a run is started with: the stored one, with Deliver's
 * instructions written fresh. The stored copy of that text is never trusted,
 * so a run cannot start on wording an older version of the board saved.
 */
export function launchConfig(
  defaults: WorkgraphLaunchConfig,
  stored: StoredSteps,
): WorkgraphLaunchConfig {
  if (!defaults.finalization) return defaults;
  const { deliver } = stepsView(defaults, stored);
  return {
    ...defaults,
    finalization: {
      ...defaults.finalization,
      instructions: deliverInstructions(deliver),
    },
  };
}

function readSkills(value: unknown, name: string): StepConfig {
  const raw = asObject(value);
  if (!raw) throw new HttpError(400, `${name} is missing from the table.`);
  if (raw.skills !== undefined && !Array.isArray(raw.skills)) {
    throw new HttpError(400, `${name}'s skills must be a list of names.`);
  }
  return { skills: cleanSkills(raw.skills) };
}

function readWithExtra(value: unknown, name: string): StepWithExtra {
  const { skills } = readSkills(value, name);
  const extra = asObject(value)?.extra ?? "";
  if (typeof extra !== "string") {
    throw new HttpError(400, `${name}'s extra instructions must be text.`);
  }
  if (extra.length > MAX_STEP_EXTRA) {
    throw new HttpError(
      400,
      `${name}'s extra instructions are too long (${extra.length} > ${MAX_STEP_EXTRA} characters).`,
    );
  }
  return { skills, extra: extra.trim() };
}

/** The bridge block with each step role's skills replaced by `skills`, and
 * every other role's left as they are. Undefined when nothing is left. */
function withStepSkills(
  bridge: WorkgraphLaunchConfig["subagentsExecutor"],
  skills: (role: keyof BridgeOptions) => string[] | undefined,
): WorkgraphLaunchConfig["subagentsExecutor"] {
  const options: BridgeOptions = { ...(bridge?.options ?? {}) };
  for (const { role } of ROLE_STEPS) {
    const names = skills(role) ?? [];
    if (names.length > 0) options[role] = { skills: names };
    else delete options[role];
  }
  const kept = Object.keys(options).length > 0;
  if (!bridge && !kept) return undefined;
  const { options: _replaced, ...rest } = bridge ?? { enabled: false };
  return { ...rest, ...(kept ? { options } : {}) };
}

/**
 * A saved table, split into its homes. Throws 400 with a message that says
 * what to change; nothing is written by this function.
 */
export function applySteps(
  defaults: WorkgraphLaunchConfig,
  input: unknown,
): { defaults: WorkgraphLaunchConfig; stored: StoredSteps } {
  const raw = asObject(input);
  if (!raw) throw new HttpError(400, "Steps must be an object.");

  const byRole: Partial<Record<keyof BridgeOptions, string[]>> = {
    // The Plan row is newer than the others. A client that does not know it
    // leaves it out, and that must not erase the planner's skills.
    planner:
      raw.plan === undefined
        ? cleanSkills(defaults.subagentsExecutor?.options?.planner?.skills)
        : readSkills(raw.plan, "Plan").skills,
    implementer: readSkills(raw.implement, "Implement").skills,
    reviewer: readSkills(raw.review, "Review").skills,
    revision: readSkills(raw.revise, "Revise").skills,
  };
  const deliver = readWithExtra(raw.deliver, "Deliver");
  byRole.finalizer = deliver.skills;
  const deliverRaw = asObject(raw.deliver);
  const enabled = deliverRaw?.enabled === true;
  const timeoutRaw = deliverRaw?.timeoutMs;
  if (timeoutRaw !== undefined && !validTimeout(timeoutRaw)) {
    throw new HttpError(
      400,
      `Deliver's timeout must be a whole number of milliseconds between 1 and ${MAX_DELIVER_TIMEOUT_MS}.`,
    );
  }
  const timeoutMs = validTimeout(timeoutRaw)
    ? timeoutRaw
    : DEFAULT_DELIVER_TIMEOUT_MS;
  if (enabled && defaults.subagentsExecutor?.enabled !== true) {
    throw new HttpError(
      400,
      "Deliver needs the subagents bridge. Turn the bridge on under Run options, or turn Deliver off.",
    );
  }
  const prReview: NonNullable<StoredSteps["prReview"]> = {
    ...readWithExtra(raw.prReview, "PR review"),
    // Only an explicit `false` switches it off: a client that does not know
    // the setting must not turn reviews off by leaving it out.
    ...(asObject(raw.prReview)?.auto === false ? { auto: false as const } : {}),
  };

  const { finalization: _finalization, subagentsExecutor, ...rest } = defaults;
  const bridge = withStepSkills(subagentsExecutor, (role) => byRole[role]);
  const next: WorkgraphLaunchConfig = {
    ...rest,
    ...(bridge ? { subagentsExecutor: bridge } : {}),
    ...(enabled
      ? {
          finalization: {
            instructions: deliverInstructions(deliver),
            timeoutMs,
          },
        }
      : {}),
  };

  const stored: StoredSteps = {
    deliver: { extra: deliver.extra, timeoutMs },
  };
  if (isStored(prReview)) stored.prReview = prReview;
  return { defaults: next, stored };
}

/**
 * Run options saves the launch config whole, from a form that shows no step.
 * The steps table is the only writer of what it holds, so whatever that form
 * sent for Deliver and for the skills of a step's role is replaced with what
 * is stored.
 */
export function keepSteps(
  stored: WorkgraphLaunchConfig,
  next: WorkgraphLaunchConfig,
): WorkgraphLaunchConfig {
  const { finalization: _sent, subagentsExecutor, ...rest } = next;
  const bridge = withStepSkills(
    subagentsExecutor,
    (role) => stored.subagentsExecutor?.options?.[role]?.skills,
  );
  const config: WorkgraphLaunchConfig = {
    ...rest,
    ...(bridge ? { subagentsExecutor: bridge } : {}),
    ...(stored.finalization ? { finalization: stored.finalization } : {}),
  };
  if (config.finalization && config.subagentsExecutor?.enabled !== true) {
    throw new HttpError(
      400,
      "Deliver is on and needs the subagents bridge. Leave the bridge on, or turn Deliver off under Steps first.",
    );
  }
  return config;
}
