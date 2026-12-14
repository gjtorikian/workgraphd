/**
 * The user's own Pi settings, and the one part of them this UI edits:
 * pi-workgraph's role → model table, `tiers`.
 *
 * pi-workgraph reads that table itself at session start, so the UI passes no
 * model flags to a run — it shows the table and edits it in place. The same
 * table drives every pi session on the machine, which is the point: one place
 * says which model plays which role.
 *
 * pi-workgraph keeps its settings block in either of two files in each of
 * Pi's settings directories (its src/settings.ts readSettingsDir):
 *
 *   settings.json    under the `workgraph` key
 *   workgraph.json   the file is the block itself, with no key around it
 *
 * Both are read as one block, and where both set a key `workgraph.json`
 * wins. Every read here follows that rule, and a save goes to the file that
 * wins, so what this UI shows and writes is what pi-workgraph uses.
 *
 * `settings.json` is the user's real Pi config — provider, models, budgets,
 * package list — so writes here are read-modify-write, preserve every other
 * key, and REFUSE to proceed if the existing file does not parse. Clobbering
 * it would cost the user their whole Pi setup.
 *
 * These files are often SYMLINKS into a git-tracked dotfiles repo (for
 * example → hosts/<host>/workgraph.json). Renaming a temp file onto the link
 * path would REPLACE THE SYMLINK with a regular file and silently detach the
 * user's dotfiles, so writes resolve the chain with realpath() first and
 * write the resolved file.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { coerceTiers, tiersProblem } from "../shared/tiers.ts";
import type { TierSpec, WorkgraphTiers } from "../shared/types.ts";
import { HttpError } from "./httpError.ts";

/** The settings key pi-workgraph owns (its src/settings.ts SETTINGS_KEY). */
const SETTINGS_KEY = "workgraph";

/** The file pi-workgraph owns beside each `settings.json` (its SETTINGS_FILE). */
const WORKGRAPH_FILE = "workgraph.json";

type Settings = Record<string, unknown>;

/**
 * Pi's agent directory, found the way Pi finds it (its getAgentDir):
 * `PI_CODING_AGENT_DIR` when set, `~` expanded, else `~/.pi/agent`.
 * `PWUI_PI_HOME` comes first so tests and a sandbox board can point at a
 * fixture tree instead of the real one.
 */
export function piAgentDir(): string {
  const dir = process.env.PWUI_PI_HOME || process.env.PI_CODING_AGENT_DIR;
  if (!dir) return path.join(os.homedir(), ".pi", "agent");
  if (dir === "~") return os.homedir();
  return dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(2)) : dir;
}

/** A repo's own Pi settings directory. */
export function projectPiDir(repoPath: string): string {
  return path.join(repoPath, ".pi");
}

export function userSettingsPath(): string {
  return path.join(piAgentDir(), "settings.json");
}

export function userWorkgraphPath(): string {
  return path.join(piAgentDir(), WORKGRAPH_FILE);
}

/** The two files of one settings directory that can hold the block. */
export function workgraphFilesIn(dir: string): {
  settings: string;
  own: string;
} {
  return {
    settings: path.join(dir, "settings.json"),
    own: path.join(dir, WORKGRAPH_FILE),
  };
}

/** `~/…` form for display; the absolute path when it is not under home. */
export function displayPath(file: string): string {
  const home = os.homedir();
  return file === home || file.startsWith(home + path.sep)
    ? `~${file.slice(home.length)}`
    : file;
}

function asObject(value: unknown): Settings | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Settings)
    : null;
}

/** Null for a missing or unreadable file. Whether a file that is there but
 * does not parse is tolerable is each caller's decision, not this one's. */
async function readFileOrNull(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

function parse(text: string): Settings | null {
  try {
    return asObject(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Tolerant read for display: missing or broken means "nothing set". */
async function readForDisplay(file: string): Promise<Settings> {
  const text = await readFileOrNull(file);
  if (text === null) return {};
  const parsed = parse(text);
  if (!parsed) {
    console.error(
      `[pi-workgraph-ui] ${file} does not parse as JSON — showing no tiers.`,
    );
    return {};
  }
  return parsed;
}

/**
 * Strict read for the write path. A file that exists but does not parse is a
 * hard stop: overwriting it would destroy the user's Pi configuration.
 */
async function readForWrite(file: string): Promise<Settings> {
  const text = await readFileOrNull(file);
  if (text === null) return {};
  const parsed = parse(text);
  if (!parsed) {
    throw new HttpError(
      500,
      `${displayPath(file)} is not valid JSON. Refusing to write on top of ` +
        `it — fix or move the file, then retry.`,
    );
  }
  return parsed;
}

/** Write through `link`, never onto it: see the note on symlinks above. */
async function writeJsonFile(link: string, value: Settings): Promise<void> {
  let target = link;
  try {
    target = await fs.realpath(link);
  } catch {
    // No such file yet — create it where the link would have been.
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await fs.rename(tmp, target);
}

function tiersIn(settings: Settings): WorkgraphTiers {
  return coerceTiers(asObject(settings[SETTINGS_KEY])?.tiers);
}

/**
 * One settings directory's tier table. `tiers` is one key of the block, so
 * the table in `workgraph.json` replaces the one in `settings.json` whole;
 * an empty or unreadable table there counts as not set, as it does to
 * pi-workgraph.
 */
async function tiersInDir(dir: string): Promise<WorkgraphTiers> {
  const files = workgraphFilesIn(dir);
  const own = coerceTiers((await readForDisplay(files.own)).tiers);
  if (Object.keys(own).length > 0) return own;
  return tiersIn(await readForDisplay(files.settings));
}

/** The machine-level tier table, as stored. */
export async function readUserTiers(): Promise<WorkgraphTiers> {
  return tiersInDir(piAgentDir());
}

/** A repo's own table, from its `.pi/` — pi-workgraph prefers it there. */
export async function readProjectTiers(
  repoPath: string,
): Promise<WorkgraphTiers> {
  return tiersInDir(projectPiDir(repoPath));
}

/**
 * The tier a run in `repoPath` uses for `role`. pi-workgraph picks ONE table
 * (its src/settings.ts effectiveTiers) — the repo's own settings when they
 * have one, else the machine-level settings — and never merges them role by
 * role: a repo table that leaves a role out means that role runs untiered
 * there. (A table stored with the `workgraph_tiers` tool sits between the two
 * and is not visible from here.)
 */
export async function effectiveTier(
  repoPath: string,
  role: string,
): Promise<TierSpec | null> {
  const project = await readProjectTiers(repoPath);
  const table =
    Object.keys(project).length > 0 ? project : await readUserTiers();
  return table[role] ?? null;
}

/**
 * One key of the block pi-workgraph reads for a session in `repoPath`, as it
 * resolves it (its src/settings.ts): the repo's own settings directory before
 * the machine's, and in each, `workgraph.json` before `settings.json`. The
 * first place that sets the key wins whole; nothing is merged across them.
 * `file` is where it was found, for display.
 */
export async function readWorkgraphKey(
  repoPath: string,
  key: string,
): Promise<{ value: unknown; file: string } | null> {
  for (const dir of [projectPiDir(repoPath), piAgentDir()]) {
    const files = workgraphFilesIn(dir);
    const own = (await readForDisplay(files.own))[key];
    if (own !== undefined && own !== null)
      return { value: own, file: files.own };
    const shared = asObject(
      (await readForDisplay(files.settings))[SETTINGS_KEY],
    )?.[key];
    if (shared !== undefined && shared !== null)
      return { value: shared, file: files.settings };
  }
  return null;
}

/** The pins one file's block holds: role → executor, names that are text. */
function pinsIn(block: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [role, executor] of Object.entries(
    asObject(asObject(block)?.executors) ?? {},
  )) {
    if (typeof executor === "string" && executor.trim())
      out[role] = executor.trim();
  }
  return out;
}

/**
 * The executor each role is pinned to for a session in `repoPath`.
 * pi-workgraph merges this key role by role (its src/settings.ts
 * readSettingsDir and settingsExecutors), unlike every other key: the
 * machine's settings first, then the repo's, and in each directory
 * `settings.json` first, then `workgraph.json`. A later place wins a role.
 */
export async function readExecutorPins(
  repoPath: string,
): Promise<Record<string, string>> {
  const pins: Record<string, string> = {};
  for (const dir of [piAgentDir(), projectPiDir(repoPath)]) {
    const files = workgraphFilesIn(dir);
    Object.assign(
      pins,
      pinsIn((await readForDisplay(files.settings))[SETTINGS_KEY]),
      pinsIn(await readForDisplay(files.own)),
    );
  }
  return pins;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where the machine-level table is saved, and the key it sits under there.
 * A `workgraph.json` that exists gets it, because its `tiers` would win over
 * anything written to `settings.json`. Without that file the table stays in
 * `settings.json`, which every pi-workgraph version reads; this UI does not
 * create a `workgraph.json` for a user who has not chosen one.
 */
export async function userTiersLocation(): Promise<{
  file: string;
  key: string;
}> {
  const own = userWorkgraphPath();
  return (await exists(own))
    ? { file: own, key: "tiers" }
    : { file: userSettingsPath(), key: `${SETTINGS_KEY}.tiers` };
}

/** `block` with its `tiers` replaced; an empty table removes the key. */
function withTiers(block: Settings, tiers: WorkgraphTiers): Settings {
  const next = { ...block };
  if (Object.keys(tiers).length > 0) next.tiers = tiers;
  else delete next.tiers;
  return next;
}

/** `settings` with the `workgraph` block's `tiers` replaced. A block left
 * with no keys is removed, as if it had never been written. */
function withBlockTiers(settings: Settings, tiers: WorkgraphTiers): Settings {
  const block = withTiers(asObject(settings[SETTINGS_KEY]) ?? {}, tiers);
  const next = { ...settings };
  if (Object.keys(block).length > 0) next[SETTINGS_KEY] = block;
  else delete next[SETTINGS_KEY];
  return next;
}

/**
 * Replace the machine-level tier table and leave every other key — the rest
 * of the block included — exactly as it was. An empty table removes the key
 * rather than writing `{}`, so clearing the last row leaves the file as if
 * tiers had never been set.
 */
export async function writeUserTiers(raw: unknown): Promise<WorkgraphTiers> {
  const problem = tiersProblem(raw);
  if (problem) throw new HttpError(400, problem);
  const tiers = coerceTiers(raw);

  const settingsFile = userSettingsPath();
  const { file } = await userTiersLocation();
  if (file === settingsFile) {
    const settings = await readForWrite(settingsFile);
    await writeJsonFile(settingsFile, withBlockTiers(settings, tiers));
    return tiers;
  }

  await writeJsonFile(file, withTiers(await readForWrite(file), tiers));
  if (Object.keys(tiers).length === 0) {
    // Clearing has to clear: a table left in settings.json takes over the
    // moment workgraph.json stops setting one. A settings.json that does not
    // parse is left alone — pi-workgraph reads nothing from it either.
    const text = await readFileOrNull(settingsFile);
    const settings = text === null ? null : parse(text);
    if (settings && Object.keys(tiersIn(settings)).length > 0) {
      await writeJsonFile(settingsFile, withBlockTiers(settings, {}));
    }
  }
  return tiers;
}
