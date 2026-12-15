/**
 * The registered-projects list and the global workgraph launch config,
 * persisted to ~/.config/pi-workgraph-ui/registry.json.
 *
 * Registering a project NEVER touches the repo — this file is the only thing
 * the UI owns on disk outside a project's own work store and `.pi` state.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cleanCheck, type CheckCommands } from "../shared/check.ts";
import type {
  ProjectSection,
  ProjectsLayout,
  WorkgraphLaunchConfig,
} from "../shared/types.ts";
import { skillOptions } from "./launch.ts";
import { coerceStoredSteps, launchConfig, type StoredSteps } from "./steps.ts";

export interface RegistryEntry {
  id: string;
  name: string;
  path: string;
}

interface RegistryFile {
  version: 1;
  projects: RegistryEntry[];
  /** The one launch config: global, machine-level. Projects do not override it. */
  workgraphDefaults: WorkgraphLaunchConfig;
  /** How the human arranged the projects rail — sections and their order. */
  railLayout: ProjectsLayout;
  /** The board's own steps (see server/steps.ts). Absent rows are defaults. */
  steps: StoredSteps;
  /** Check commands typed here, by project id (see shared/check.ts). A repo
   * with no entry uses its own Pi settings, or what its files suggest. */
  checks: Record<string, CheckCommands>;
}

export function registryPath(): string {
  const base =
    process.env.PWUI_CONFIG_DIR ??
    path.join(
      process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"),
      "pi-workgraph-ui",
    );
  return path.join(base, "registry.json");
}

/**
 * Stable, filesystem- and URL-safe id for a path. The slug alone can collide
 * (`/a/b-c` and `/a/b/c` both slug to `a-b-c`), so a short digest of the full
 * path is appended — the id stays human-readable and stays unique.
 */
export function projectIdFor(absPath: string): string {
  const slug = absPath
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  const digest = createHash("sha256").update(absPath).digest("hex").slice(0, 8);
  return `${slug || "project"}-${digest}`;
}

function emptyFile(): RegistryFile {
  return {
    version: 1,
    projects: [],
    workgraphDefaults: {},
    railLayout: emptyLayout(),
    steps: {},
    checks: {},
  };
}

function emptyLayout(): ProjectsLayout {
  return { sections: [] };
}

/**
 * A section's members, as a set: ids only, deduped across the whole layout,
 * and sorted so the same membership always serializes the same way. Order
 * carries no meaning — the rail renders every section alphabetically by name.
 */
function coerceIds(value: unknown, claimed: Set<string>): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item === "" || claimed.has(item)) continue;
    claimed.add(item);
    out.push(item);
  }
  return out.sort();
}

/**
 * Rebuild the rail arrangement defensively. A layout can only ever group what
 * the registry already lists, so anything unparseable here is dropped rather
 * than repaired: the client re-derives the missing pieces (unknown ids
 * disappear, unclaimed projects show up in the default group) on the next
 * render.
 *
 * A project two sections both claim belongs to the first, so the rail can
 * never show the same project twice. Layouts written before sections held a
 * plain set carried an `ungrouped` list; it is ignored, and those projects
 * land in the default group by being unclaimed — which is what that key
 * always meant.
 */
function coerceLayout(value: unknown): ProjectsLayout {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return emptyLayout();
  }
  const raw = value as { sections?: unknown };
  const claimed = new Set<string>();
  const sections: ProjectSection[] = [];
  const sectionIds = new Set<string>();
  if (Array.isArray(raw.sections)) {
    for (const item of raw.sections) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Partial<ProjectSection>;
      if (typeof entry.id !== "string" || entry.id === "") continue;
      if (sectionIds.has(entry.id)) continue;
      sectionIds.add(entry.id);
      sections.push({
        id: entry.id,
        name: typeof entry.name === "string" ? entry.name : "",
        projectIds: coerceIds(entry.projectIds, claimed),
        // Normalized to a real boolean so absent, false, and anything
        // unparseable all mean the same thing: open.
        collapsed: entry.collapsed === true,
      });
    }
  }
  return { sections };
}

/** Saved checks, each cleaned the way a save cleans it. Anything that would
 * not be accepted today is dropped, so a run is never told a bad command. */
function coerceChecks(value: unknown): Record<string, CheckCommands> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, CheckCommands> = {};
  for (const [id, raw] of Object.entries(value)) {
    const cleaned = cleanCheck(raw);
    if ("check" in cleaned && cleaned.check) out[id] = cleaned.check;
  }
  return out;
}

/**
 * True when a stored config still names a model or thinking level per role.
 * Those were this UI's own model choices; the tier table in Pi's settings
 * replaced them, so they are dropped on load (see coerceLaunchConfig) — after
 * the file that held them has been copied aside.
 */
export function hasLegacyModelOptions(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const bridge = (value as { subagentsExecutor?: unknown }).subagentsExecutor;
  if (!bridge || typeof bridge !== "object") return false;
  const options = (bridge as { options?: unknown }).options;
  if (!options || typeof options !== "object") return false;
  return Object.values(options as Record<string, unknown>).some(
    (option) =>
      !!option &&
      typeof option === "object" &&
      ("model" in option || "thinking" in option),
  );
}

/**
 * The stored launch config, minus anything that names a model. Per-role
 * options keep their skills and nothing else, so a config written before
 * tiers moved to Pi's settings can never outrank that table again.
 */
function coerceLaunchConfig(value: unknown): WorkgraphLaunchConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const config = { ...(value as WorkgraphLaunchConfig) };
  const bridge = config.subagentsExecutor;
  if (bridge && typeof bridge === "object") {
    const { options: stored, ...rest } = bridge;
    const options = skillOptions(stored);
    config.subagentsExecutor = { ...rest, ...(options ? { options } : {}) };
  }
  return config;
}

export function coerceFile(parsed: unknown): RegistryFile {
  if (!parsed || typeof parsed !== "object") return emptyFile();
  // v1 files have no workgraphDefaults key — absent simply means "no global
  // config yet", so old registries load without a migration step.
  const defaults = coerceLaunchConfig(
    (parsed as { workgraphDefaults?: unknown }).workgraphDefaults,
  );
  const railLayout = coerceLayout(
    (parsed as { railLayout?: unknown }).railLayout,
  );
  const steps = coerceStoredSteps((parsed as { steps?: unknown }).steps);
  const checks = coerceChecks((parsed as { checks?: unknown }).checks);
  const raw = (parsed as { projects?: unknown }).projects;
  if (!Array.isArray(raw)) {
    return {
      ...emptyFile(),
      workgraphDefaults: defaults,
      railLayout,
      steps,
      checks,
    };
  }
  const projects: RegistryEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Partial<RegistryEntry>;
    if (typeof entry.path !== "string" || entry.path.length === 0) continue;
    const abs = path.resolve(entry.path);
    projects.push({
      id:
        typeof entry.id === "string" && entry.id ? entry.id : projectIdFor(abs),
      name:
        typeof entry.name === "string" && entry.name
          ? entry.name
          : path.basename(abs),
      path: abs,
    });
  }
  return {
    version: 1,
    projects,
    workgraphDefaults: defaults,
    railLayout,
    steps,
    checks,
  };
}

/** In-memory copy of the registry; the file is the durable backing store. */
export class Registry {
  private entries: RegistryEntry[] = [];
  private defaults: WorkgraphLaunchConfig = {};
  private layout: ProjectsLayout = emptyLayout();
  private steps: StoredSteps = {};
  private checks: Record<string, CheckCommands> = {};
  private loaded = false;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly file = registryPath()) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const text = await fs.readFile(this.file, "utf8");
      const parsed: unknown = JSON.parse(text);
      const file = coerceFile(parsed);
      this.entries = file.projects;
      this.defaults = file.workgraphDefaults;
      this.layout = file.railLayout;
      this.steps = file.steps;
      this.checks = file.checks;
      const stored = (parsed as { workgraphDefaults?: unknown } | null)
        ?.workgraphDefaults;
      if (!process.env.WORKGRAPHD_MODE && hasLegacyModelOptions(stored))
        await this.retireModelOptions(text);
    } catch {
      // Missing or corrupt registry starts empty rather than crashing the
      // server — the user can always re-add projects.
      this.entries = [];
      this.defaults = {};
      this.layout = emptyLayout();
      this.steps = {};
      this.checks = {};
    }
    this.loaded = true;
  }

  list(): RegistryEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  get(id: string): RegistryEntry | null {
    const found = this.entries.find((entry) => entry.id === id);
    return found ? { ...found } : null;
  }

  findByPath(absPath: string): RegistryEntry | null {
    const found = this.entries.find((entry) => entry.path === absPath);
    return found ? { ...found } : null;
  }

  async add(absPath: string, name?: string): Promise<RegistryEntry> {
    const existing = this.findByPath(absPath);
    if (existing) return existing;
    const entry: RegistryEntry = {
      id: projectIdFor(absPath),
      name: name ?? path.basename(absPath),
      path: absPath,
    };
    await this.persist((next) => {
      if (!next.projects.some((p) => p.path === absPath))
        next.projects = [...next.projects, entry];
    });
    return { ...entry };
  }

  async remove(id: string): Promise<boolean> {
    if (!this.get(id)) return false;
    await this.persist((next) => {
      next.projects = next.projects.filter((entry) => entry.id !== id);
      const { [id]: _forgotten, ...kept } = next.checks;
      next.checks = kept;
    });
    return true;
  }

  /** The check typed for a project under Settings, or null when none was. */
  getCheck(id: string): CheckCommands | null {
    const saved = this.checks[id];
    return saved ? { ...saved } : null;
  }

  /** Save a project's check; null forgets it. */
  async setCheck(id: string, check: CheckCommands | null): Promise<void> {
    const { [id]: _previous, ...rest } = this.checks;
    this.checks = check ? { ...rest, [id]: { ...check } } : rest;
    await this.persist();
  }

  /** The launch config as stored. A run starts from getLaunchConfig(). */
  getDefaults(): WorkgraphLaunchConfig {
    return { ...this.defaults };
  }

  /** The config a run is started with: the stored one, with the text this
   * board writes for Deliver filled in fresh (see server/steps.ts). */
  getLaunchConfig(): WorkgraphLaunchConfig {
    return launchConfig(this.getDefaults(), this.getSteps());
  }

  async setDefaults(
    config: WorkgraphLaunchConfig,
  ): Promise<WorkgraphLaunchConfig> {
    this.defaults = coerceLaunchConfig(config);
    await this.persist();
    return { ...this.defaults };
  }

  /** The board's steps, as stored. server/steps.ts turns them into a table. */
  getSteps(): StoredSteps {
    return coerceStoredSteps(this.steps);
  }

  /**
   * Save the steps table. Deliver's live copy is part of the launch config,
   * so both halves are replaced together and written once: a crash cannot
   * leave the table half saved.
   */
  async setSteps(
    steps: StoredSteps,
    config: WorkgraphLaunchConfig,
  ): Promise<void> {
    this.steps = coerceStoredSteps(steps);
    this.defaults = coerceLaunchConfig(config);
    await this.persist();
  }

  /**
   * One-time: the file on disk still holds per-role models that load() just
   * dropped. Copy it aside first — those were deliberate choices and the
   * human may want to re-enter them as tiers — then rewrite it without them.
   * A failed copy leaves the file untouched; the models are already ignored
   * in memory either way, so the next start simply tries again.
   */
  private async retireModelOptions(original: string): Promise<void> {
    const dir = path.join(path.dirname(this.file), "backups");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const copy = path.join(dir, `registry-before-settings-tiers-${stamp}.json`);
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(copy, original, "utf8");
    } catch {
      return;
    }
    console.log(
      `[pi-workgraph-ui] per-role models moved to Pi's workgraph.tiers; ` +
        `the old values are kept in ${copy}`,
    );
    await this.persist().catch(() => undefined);
  }

  /**
   * The rail arrangement. It rides in this file rather than a sibling one
   * because it is the same kind of thing as the project list — a preference
   * about registered projects — and sharing the file means sharing the one
   * serialized atomic write chain.
   */
  getLayout(): ProjectsLayout {
    return coerceLayout(this.layout);
  }

  /** Takes `unknown` on purpose: coercion IS the validation, so the route
   * hands over the request body without pretending to have checked it. */
  async setLayout(layout: unknown): Promise<ProjectsLayout> {
    this.layout = coerceLayout(layout);
    await this.persist();
    return this.getLayout();
  }

  /** Serialized temp-file + rename so a crash mid-write cannot truncate it. */
  private persist(membership?: (next: RegistryFile) => void): Promise<void> {
    // Build each snapshot inside the queue so concurrent adds compose. A new
    // checkout must only become visible to automation after a durable write.
    const run = async () => {
      const snapshot: RegistryFile = {
        version: 1,
        projects: this.entries,
        workgraphDefaults: this.defaults,
        railLayout: this.layout,
        steps: this.steps,
        checks: this.checks,
      };
      const checks = this.checks;
      membership?.(snapshot);
      const dir = path.dirname(this.file);
      await fs.mkdir(dir, { recursive: true });
      const tmp = path.join(
        dir,
        `.registry.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
      );
      await fs.writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
      await fs.rename(tmp, this.file);
      this.entries = snapshot.projects;
      if (this.checks === checks) this.checks = snapshot.checks;
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }
}
