/**
 * Which check a repo's runs use, and how a run is told.
 *
 * shared/check.ts says where a check can come from. This module reads those
 * places for one repo and turns the answer into three things: the row the UI
 * shows, the environment a coordinator is started with, and what is written
 * on a card as it is made ready. pi-workgraph reads `WORKGRAPH_CHECK` as its
 * `check` block, so the repo's check and setup reach a run without a file
 * being written into the repo. The command is on the card as well, because
 * a coordinator already running when a check is saved was started without
 * it and an environment cannot be changed from outside.
 *
 * A check in the repo's own Pi settings needs no help: pi-workgraph reads it
 * itself, so nothing is sent and the repo's file stays the one source.
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  checkStamp,
  detectCheck,
  ownProof,
  type CheckCommands,
  type DetectedCheck,
  type ProjectCheck,
  type ProjectCheckView,
  type RepoFacts,
} from "../shared/check.ts";
import type { Issue, RiskTier } from "../shared/types.ts";
import { HttpError } from "./httpError.ts";
import { displayPath, readWorkgraphKey } from "./piSettings.ts";
import type { RegistryEntry } from "./registry.ts";

/** pi-workgraph's CHECK_ENV_VAR (its src/config.ts). */
export const CHECK_ENV_VAR = "WORKGRAPH_CHECK";

/** A Makefile past this is not read: only its `test:` line matters. */
const MAX_MANIFEST_BYTES = 1_000_000;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) return undefined;
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

async function readJson(file: string): Promise<unknown> {
  const raw = await readText(file);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** What the top of the repo holds. A repo that cannot be read holds nothing. */
export async function repoFacts(repoPath: string): Promise<RepoFacts> {
  let names: string[] = [];
  try {
    names = await fs.readdir(repoPath);
  } catch {
    // Missing or unreadable: nothing is detected, which is the truth.
  }
  const files = new Set(names);
  const at = (name: string) => path.join(repoPath, name);
  const makefile = ["Makefile", "makefile", "GNUmakefile"].find((name) =>
    files.has(name),
  );
  const [packageJson, composerJson, makeText] = await Promise.all([
    files.has("package.json") ? readJson(at("package.json")) : undefined,
    files.has("composer.json") ? readJson(at("composer.json")) : undefined,
    makefile ? readText(at(makefile)) : undefined,
  ]);
  return {
    files,
    ...(packageJson !== undefined ? { packageJson } : {}),
    ...(composerJson !== undefined ? { composerJson } : {}),
    ...(makeText !== undefined ? { makefile: makeText } : {}),
  };
}

/** The `check` block pi-workgraph would read for this repo by itself. */
interface SettingsCheck {
  file: string;
  command: string | null;
  /** The rest of the block that is worth keeping when the board supplies
   * the command: pi-workgraph takes `WORKGRAPH_CHECK` as the whole block.
   * Only values it would accept, since a bad one there stops dispatch. */
  carried: { setup?: string; timeoutMs?: number; testGlobs?: string[] };
}

async function settingsCheck(repoPath: string): Promise<SettingsCheck | null> {
  const found = await readWorkgraphKey(repoPath, "check");
  const block = record(found?.value);
  if (!found || !block) return null;
  const carried: SettingsCheck["carried"] = {};
  const setup = text(block.setup);
  if (setup) carried.setup = setup;
  const timeout = block.timeoutMs;
  if (
    typeof timeout === "number" &&
    Number.isFinite(timeout) &&
    timeout > 0 &&
    timeout <= 2_147_483_647
  )
    carried.timeoutMs = timeout;
  const globs = block.testGlobs;
  if (
    Array.isArray(globs) &&
    globs.length > 0 &&
    globs.every((glob) => text(glob) !== null)
  )
    carried.testGlobs = globs.map((glob) => (glob as string).trim());
  return { file: found.file, command: text(block.command), carried };
}

export interface ResolvedCheck {
  view: ProjectCheckView;
  /** What to add to a coordinator's environment. Empty when pi-workgraph
   * needs no telling: the repo's settings hold the check, or there is none. */
  env: Record<string, string>;
}

/** One repo's check: what applies, what was saved, and what a run is told. */
export async function resolveCheck(
  entry: RegistryEntry,
  saved: CheckCommands | null,
  fallback?: () => Promise<DetectedCheck | null>,
): Promise<ResolvedCheck> {
  const [facts, settings] = await Promise.all([
    repoFacts(entry.path),
    settingsCheck(entry.path),
  ]);
  const detected =
    detectCheck(facts) ??
    (!saved && !settings?.command && fallback ? await fallback() : null);
  const settingsSetup = settings?.carried.setup ?? null;

  let check: ProjectCheck | null = null;
  if (saved) {
    check = {
      command: saved.command,
      setup: saved.setup ?? settingsSetup,
      source: "saved",
      from: "Settings",
    };
  } else if (settings?.command) {
    check = {
      command: settings.command,
      setup: settingsSetup,
      source: "settings",
      from: displayPath(settings.file),
    };
  } else if (detected) {
    check = {
      command: detected.command,
      // The repo's own setup is a deliberate choice; a detected one is not.
      setup: settingsSetup ?? detected.setup,
      source: "detected",
      from: detected.from,
    };
  }

  const env: Record<string, string> = {};
  if (check && check.source !== "settings") {
    const { setup: _setup, ...carried } = settings?.carried ?? {};
    env[CHECK_ENV_VAR] = JSON.stringify({
      ...carried,
      command: check.command,
      ...(check.setup ? { setup: check.setup } : {}),
    });
  }
  return {
    view: {
      projectId: entry.id,
      name: entry.name,
      check,
      saved,
      detected,
    },
    env,
  };
}

/**
 * Whether pi-workgraph's check gate would stop this tier with nothing to
 * run. It enforces at every tier unless the policy in Pi's settings turns it
 * down (its src/policy.ts); a run this board starts gets no other policy.
 */
async function checkGateEnforces(
  repoPath: string,
  tier: RiskTier,
): Promise<boolean> {
  const policy = record((await readWorkgraphKey(repoPath, "policy"))?.value);
  const mode = record(record(policy?.[tier])?.gates)?.check;
  return mode !== "observe" && mode !== "off";
}

/** Where a card is being made ready, which decides what the refusal offers. */
export type ReadyWay = "approve" | "follow-up" | "create" | "import";

const WAY_OUT: Record<ReadyWay, string> = {
  approve: "Add one under Settings → Checks, then run this again.",
  "follow-up": "Add one under Settings → Checks, then send this again.",
  create: "Add one under Settings → Checks, then create this again.",
  import: "Add one under Settings → Checks, then import this again.",
};

/**
 * The check for a card that is about to be made ready: what to write on the
 * card (see checkStamp), or a refusal when the work could only stop at the
 * check gate.
 *
 * pi-workgraph's own approve refuses work above low risk that has no check,
 * no repository default and no waiver. This board writes approvals itself,
 * so without the same rule such work runs, is implemented, and then
 * escalates with nothing to show for the model time. Refusing here says so
 * before anything starts, and says where to add the command.
 *
 * `tier` is what the caller is about to stamp; absent means the issue keeps
 * its own, and an issue with none is medium, as it is to pi-workgraph.
 */
export async function checkForReady(
  entry: RegistryEntry,
  saved: CheckCommands | null,
  issue: Issue | null,
  tier: RiskTier | undefined,
  way: ReadyWay,
): Promise<Record<string, string | boolean>> {
  const metadata = issue?.metadata ?? {};
  const { check } = (await resolveCheck(entry, saved)).view;
  const stamp = checkStamp(metadata, check);
  const effective = tier ?? issue?.riskTier ?? "medium";
  if (
    effective === "low" ||
    check ||
    ownProof(metadata) ||
    !(await checkGateEnforces(entry.path, effective))
  )
    return stamp;
  throw new HttpError(
    409,
    `${entry.name} has no check command, and work above low risk cannot pass without one. ${WAY_OUT[way]}`,
  );
}
