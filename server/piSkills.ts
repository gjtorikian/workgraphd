/**
 * The skills Pi has on this machine, for the Steps table to suggest.
 *
 * Read from the three places Pi's own settings give it skills: the `skills`
 * folder in Pi's agent directory, the paths listed under `skills` in Pi's
 * settings, and the packages listed under `packages` there. Skills a single
 * repo provides (its `.pi` folder, a package installed for that repo alone)
 * are not listed, so this is a suggestion list and never a whitelist: a name
 * typed by hand is passed to Pi as written.
 *
 * Where a package lives and which of its folders hold skills follow Pi's
 * package manager (its `dist/core/package-manager.js` and docs/packages.md).
 * Nothing is installed or fetched here: a package Pi has not installed yet
 * simply has no folder to read.
 *
 * Nothing here throws. A missing folder, an unreadable file, or settings that
 * do not parse all mean "fewer suggestions".
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PiSkill } from "../shared/steps.ts";
import { piAgentDir, userSettingsPath } from "./piSettings.ts";

const SKILL_FILE = "SKILL.md";
/** `skills/<area>/<name>/SKILL.md` is a common layout; two levels of grouping
 * is as deep as anyone nests them. */
const MAX_DEPTH = 3;
const MAX_FRONTMATTER_BYTES = 8_192;

/** `name` and `description` from a SKILL.md's leading `---` block. */
export function parseSkillFrontmatter(text: string): {
  name: string | null;
  description: string | null;
} {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { name: null, description: null };
  let name: string | null = null;
  let description: string | null = null;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break;
    const match = /^(name|description):\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = (match[2] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
    if (!value || value === "|" || value === ">") continue;
    if (match[1] === "name") name ??= value;
    else description ??= value;
  }
  return { name, description };
}

async function readSkill(dir: string): Promise<PiSkill | null> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(path.join(dir, SKILL_FILE), "r");
    const { buffer, bytesRead } = await handle.read(
      Buffer.alloc(MAX_FRONTMATTER_BYTES),
      0,
      MAX_FRONTMATTER_BYTES,
      0,
    );
    const parsed = parseSkillFrontmatter(
      buffer.subarray(0, bytesRead).toString("utf8"),
    );
    return {
      name: parsed.name ?? path.basename(dir),
      description: parsed.description,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Every skill at or under `dir`. A folder that is itself a skill is not
 * searched further. */
async function scan(dir: string, depth: number): Promise<PiSkill[]> {
  const own = await readSkill(dir);
  if (own) return [own];
  if (depth >= MAX_DEPTH) return [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: PiSkill[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    // Follow links: a dotfiles setup symlinks skill folders into place.
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    found.push(...(await scan(path.join(dir, entry.name), depth + 1)));
  }
  return found;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    return asObject(JSON.parse(await fs.readFile(file, "utf8")));
  } catch {
    return null;
  }
}

/** A path from Pi's settings: `~` is the home directory, and a relative path
 * starts at the folder the settings file is in. */
function fromSettings(item: string): string {
  if (item === "~") return os.homedir();
  return item.startsWith("~/")
    ? path.join(os.homedir(), item.slice(2))
    : path.resolve(piAgentDir(), item);
}

function settingsSkillPaths(
  settings: Record<string, unknown> | null,
): string[] {
  const raw = settings?.skills;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === "string" && !!item)
    .map(fromSettings);
}

/** True for a relative path that stays inside the folder it is joined to. */
function staysInside(relative: string): boolean {
  return (
    relative !== "" &&
    !relative.startsWith("/") &&
    !relative.includes("\\") &&
    !relative.includes("\0") &&
    !relative.split("/").includes("..")
  );
}

/** `host/owner/repo` for a git package, as Pi lays its checkouts out, or
 * null when the source is not one Pi would clone. */
function gitCheckout(source: string): string | null {
  let rest = source.startsWith("git:") ? source.slice(4).trim() : source;
  if (rest.startsWith("github:")) rest = `github.com/${rest.slice(7)}`;
  let host: string;
  let repo: string;
  const scp = /^git@([^:]+):(.+)$/.exec(rest);
  if (scp) {
    host = scp[1] ?? "";
    repo = scp[2] ?? "";
  } else if (/^(https?|ssh|git):\/\//.test(rest)) {
    try {
      const url = new URL(rest);
      host = url.hostname;
      repo = url.pathname.replace(/^\/+/, "");
    } catch {
      return null;
    }
  } else {
    const slash = rest.indexOf("/");
    if (slash < 0) return null;
    host = rest.slice(0, slash);
    repo = rest.slice(slash + 1);
    if (!host.includes(".") && host !== "localhost") return null;
  }
  // `@ref` pins a branch, tag, or commit; the checkout's folder has no ref.
  const ref = repo.indexOf("@");
  if (ref >= 0) repo = repo.slice(0, ref);
  repo = repo.replace(/\.git$/, "").replace(/\/+$/, "");
  if (!host || host.includes("/") || repo.split("/").length < 2) return null;
  return staysInside(host) && staysInside(repo) ? `${host}/${repo}` : null;
}

/**
 * The folder an entry of `packages` is installed in, or null for a source
 * with no folder to look in. Exported for tests.
 *
 * npm packages sit under `npm/node_modules` in Pi's agent directory and git
 * packages under `git/<host>/<path>`; anything else is a path on disk, used
 * where it is.
 */
export function packageDir(source: string): string | null {
  const trimmed = source.trim();
  if (!trimmed || trimmed.startsWith("builtin:")) return null;
  if (trimmed.startsWith("npm:")) {
    const spec = trimmed.slice(4).trim();
    const name = /^(@?[^@]+(?:\/[^@]+)?)(?:@.+)?$/.exec(spec)?.[1] ?? spec;
    return staysInside(name)
      ? path.join(piAgentDir(), "npm", "node_modules", name)
      : null;
  }
  if (/^(git|github|https?|ssh):/.test(trimmed)) {
    const checkout = gitCheckout(trimmed);
    return checkout ? path.join(piAgentDir(), "git", checkout) : null;
  }
  return fromSettings(trimmed);
}

const RESOURCE_KEYS = ["extensions", "skills", "prompts", "themes"] as const;

/**
 * The folders of a package that hold its skills. A package that declares its
 * resources (the `pi` key of its package.json) has exactly the skills it
 * declares; one that declares nothing uses the conventional `skills` folder.
 */
async function packageSkillRoots(dir: string): Promise<string[]> {
  const manifest = asObject(
    (await readJson(path.join(dir, "package.json")))?.pi,
  );
  if (!manifest || !RESOURCE_KEYS.some((key) => manifest[key] !== undefined)) {
    return [path.join(dir, "skills")];
  }
  const entries = Array.isArray(manifest.skills) ? manifest.skills : [];
  const roots: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    // `!pattern` and `-path` take skills away; they name no folder to read.
    if (entry.startsWith("!") || entry.startsWith("-")) continue;
    // A glob is read from the folder above its first wildcard, which can
    // only suggest more than the pattern allows, never less.
    const parts = entry.replace(/^\+/, "").replace(/^\.\//, "").split("/");
    // An entry may name one skill by its file; the skill is its folder.
    if (parts.at(-1) === SKILL_FILE) parts.pop();
    const wild = parts.findIndex((part) => /[*?[\]{}]/.test(part));
    const relative = (wild < 0 ? parts : parts.slice(0, wild)).join("/");
    if (relative === "") roots.push(dir);
    else if (staysInside(relative)) roots.push(path.join(dir, relative));
  }
  return roots;
}

/** The skill folders of every package Pi's settings install for this user.
 * A package whose skills are switched off there is left out. */
async function packageSkillPaths(
  settings: Record<string, unknown> | null,
): Promise<string[]> {
  const raw = settings?.packages;
  if (!Array.isArray(raw)) return [];
  const roots: string[] = [];
  for (const item of raw) {
    const entry = asObject(item);
    const source = typeof item === "string" ? item : entry?.source;
    if (typeof source !== "string") continue;
    if (entry) {
      const filter = entry.skills;
      // `skills: []` loads none of them, and so does `autoload: false`
      // with no skills picked back in.
      if (
        Array.isArray(filter) ? filter.length === 0 : entry.autoload === false
      )
        continue;
    }
    const dir = packageDir(source);
    if (dir) roots.push(...(await packageSkillRoots(dir)));
  }
  return roots;
}

/** Sorted by name; the first folder to define a name wins. */
export async function listPiSkills(): Promise<PiSkill[]> {
  const settings = await readJson(userSettingsPath());
  const roots = [
    path.join(piAgentDir(), "skills"),
    ...settingsSkillPaths(settings),
    ...(await packageSkillPaths(settings)),
  ];
  const byName = new Map<string, PiSkill>();
  for (const root of roots) {
    for (const skill of await scan(root, 0)) {
      if (!byName.has(skill.name)) byName.set(skill.name, skill);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
