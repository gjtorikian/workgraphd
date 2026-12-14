/**
 * The check: the command that proves a change in a repo, and the command
 * that prepares a fresh checkout for it.
 *
 * pi-workgraph will not pass work above low risk until it has run a check
 * itself, and it leaves the command to a human. On this board the human says
 * what to do and nothing else, so the board has to know the command already.
 * It looks in three places, most deliberate first:
 *
 *   saved      typed under Settings → Checks, kept with this UI
 *   settings   the repo's (or the machine's) own `workgraph.check` in Pi's
 *              settings, which pi-workgraph reads without any help
 *   detected   worked out from what the repo holds (see detectCheck)
 *
 * A saved or detected check reaches a run two ways, and nothing is written
 * into the repo for either. It is written on each card as the card is made
 * ready, which is what pi-workgraph's own approve does with a check, so the
 * card carries its proof whichever coordinator picks it up. And every
 * coordinator the board starts is told the repo's check and setup
 * (server/projectCheck.ts), which is the only way the setup command travels.
 */

/** pi-workgraph's metadata keys for an issue's own check and waiver. */
export const CHECK_KEY = "workgraph_check";
export const CHECK_WAIVER_KEY = "workgraph_check_waiver";
/**
 * Set beside a check this board wrote on a card. It is what lets a later
 * approval replace that check when the repo's has changed. A check someone
 * put on the card another way carries no mark and is never touched.
 */
export const CHECK_AUTO_KEY = "pwui_check_auto";

/** What a run is given. `setup` is null when a fresh checkout needs none. */
export interface CheckCommands {
  command: string;
  setup: string | null;
}

export type CheckSource = "saved" | "settings" | "detected";

/** The check a repo's runs use, and where it came from. */
export interface ProjectCheck extends CheckCommands {
  source: CheckSource;
  /** The file it was read from, or "Settings" when it was typed here. */
  from: string;
}

/** A check worked out from the repo's files. */
export interface DetectedCheck extends CheckCommands {
  /** The file that gave the command away. */
  from: string;
}

/** One repo's row under Settings → Checks, and what the Approve dialog shows. */
export interface ProjectCheckView {
  projectId: string;
  name: string;
  /** What runs use now. Null when nothing is known. */
  check: ProjectCheck | null;
  /** What was typed here, whether or not something else would also apply. */
  saved: CheckCommands | null;
  /** What the repo's files suggest, shown as the placeholder. */
  detected: DetectedCheck | null;
}

/** What the top of a repo holds: enough to tell how it is tested. */
export interface RepoFacts {
  /** Names in the repo's top directory. */
  files: ReadonlySet<string>;
  /** `package.json`, parsed. Absent when there is none or it does not parse. */
  packageJson?: unknown;
  /** `composer.json`, parsed. */
  composerJson?: unknown;
  /** The Makefile's text. */
  makefile?: string;
}

export const MAX_CHECK_CHARS = 1_000;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A `scripts.<name>` that does something. `npm init` writes a `test` that
 * only fails, and a check that can never pass would stop every run. */
function script(manifest: unknown, name: string): string | null {
  const value = record(record(manifest)?.scripts)?.[name];
  if (typeof value !== "string" || value.trim() === "") return null;
  return /no test specified/i.test(value) ? null : value;
}

type NodeManager = "bun" | "pnpm" | "yarn" | "npm";

/** The package manager the repo says it uses, else the one whose lockfile is
 * there, else npm. */
function nodeManager(facts: RepoFacts): NodeManager {
  const declared = record(facts.packageJson)?.packageManager;
  if (typeof declared === "string") {
    const name = declared.split("@")[0];
    if (name === "bun" || name === "pnpm" || name === "yarn" || name === "npm")
      return name;
  }
  if (facts.files.has("bun.lock") || facts.files.has("bun.lockb")) return "bun";
  if (facts.files.has("pnpm-lock.yaml")) return "pnpm";
  if (facts.files.has("yarn.lock")) return "yarn";
  return "npm";
}

/** Whether the Makefile has a `test` target of its own. */
function hasMakeTarget(makefile: string | undefined, target: string): boolean {
  if (!makefile) return false;
  return new RegExp(`^${target}\\s*:(?!=)`, "m").test(makefile);
}

function hasSuffix(files: ReadonlySet<string>, suffix: string): boolean {
  for (const name of files) if (name.endsWith(suffix)) return true;
  return false;
}

/** The command that installs what a fresh checkout is missing. Worked out
 * apart from the test command: `make test` in a Ruby repo still needs
 * `bundle install` first. */
function detectSetup(facts: RepoFacts): string | null {
  const { files } = facts;
  if (facts.packageJson !== undefined) {
    const manager = nodeManager(facts);
    if (manager === "npm")
      return files.has("package-lock.json") ? "npm ci" : "npm install";
    return `${manager} install`;
  }
  if (files.has("Gemfile")) return "bundle install";
  if (files.has("composer.json")) return "composer install";
  if (files.has("mix.exs")) return "mix deps.get";
  if (files.has("uv.lock")) return "uv sync";
  if (files.has("poetry.lock")) return "poetry install";
  return null;
}

function detectCommand(
  facts: RepoFacts,
): { command: string; from: string } | null {
  const { files } = facts;
  // The repo's own statement of how it is tested comes first.
  if (script(facts.packageJson, "test"))
    return { command: `${nodeManager(facts)} run test`, from: "package.json" };
  if (hasMakeTarget(facts.makefile, "test"))
    return { command: "make test", from: "Makefile" };
  if (script(facts.composerJson, "test"))
    return { command: "composer test", from: "composer.json" };
  // Then the ecosystems whose test command is a convention, not a choice.
  if (files.has("Cargo.toml"))
    return { command: "cargo test", from: "Cargo.toml" };
  if (files.has("go.mod")) return { command: "go test ./...", from: "go.mod" };
  if (files.has("mix.exs")) return { command: "mix test", from: "mix.exs" };
  if (files.has("Package.swift"))
    return { command: "swift test", from: "Package.swift" };
  if (files.has("gradlew"))
    return { command: "./gradlew test", from: "gradlew" };
  if (files.has("mvnw")) return { command: "./mvnw test", from: "mvnw" };
  if (files.has("pom.xml")) return { command: "mvn test", from: "pom.xml" };
  if (hasSuffix(files, ".sln"))
    return { command: "dotnet test", from: "the solution file" };
  if (files.has("Gemfile")) {
    if (files.has("Rakefile"))
      return { command: "bundle exec rake", from: "Rakefile" };
    if (files.has("spec"))
      return { command: "bundle exec rspec", from: "Gemfile" };
  }
  if (files.has("uv.lock"))
    return { command: "uv run pytest", from: "uv.lock" };
  if (files.has("poetry.lock"))
    return { command: "poetry run pytest", from: "poetry.lock" };
  return null;
}

/**
 * How this repo is tested, from its files. Null when they do not say: a
 * guessed command that cannot pass would send every run back to revise, so
 * no guess is better than a wrong one.
 */
export function detectCheck(facts: RepoFacts): DetectedCheck | null {
  const found = detectCommand(facts);
  return found ? { ...found, setup: detectSetup(facts) } : null;
}

function commandProblem(label: string, value: string): string | null {
  if (value.length > MAX_CHECK_CHARS)
    return `${label} must be ${MAX_CHECK_CHARS.toLocaleString("en-US")} characters or fewer.`;
  // One line: the command is shown on one, and a pasted script belongs in
  // the repo where it can be read and reviewed.
  if (/[\r\n]/.test(value)) return `${label} must be a single line.`;
  return null;
}

/**
 * A check as typed, cleaned. `{ check: null }` means "nothing saved": the
 * repo goes back to its own settings or to what is detected. A setup with no
 * command is a mistake, not a way to clear.
 */
export function cleanCheck(
  input: unknown,
): { check: CheckCommands | null } | { problem: string } {
  const raw = record(input) ?? {};
  for (const key of ["command", "setup"] as const) {
    const value = raw[key];
    if (value !== undefined && value !== null && typeof value !== "string")
      return { problem: `${key} must be text.` };
  }
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  const setup = typeof raw.setup === "string" ? raw.setup.trim() : "";
  if (!command) {
    return setup
      ? { problem: "A setup command needs a check command to prepare for." }
      : { check: null };
  }
  const problem =
    commandProblem("The check command", command) ??
    commandProblem("The setup command", setup);
  if (problem) return { problem };
  return { check: { command, setup: setup || null } };
}

/** Where a check came from, in a few words, for the line under a command. */
export function checkOrigin(check: ProjectCheck): string {
  if (check.source === "saved") return "set under Settings";
  if (check.source === "settings") return `from ${check.from}`;
  return `found in ${check.from}`;
}

type Metadata = Readonly<Record<string, unknown>>;

function metaText(metadata: Metadata, key: string): string {
  const value = metadata[key];
  // pi-workgraph reads a hand-written `true` as the shell builtin.
  if (key === CHECK_KEY && value === true) return "true";
  return typeof value === "string" ? value.trim() : "";
}

function markedAuto(metadata: Metadata): boolean {
  const mark = metadata[CHECK_AUTO_KEY];
  return mark === true || mark === "true";
}

/**
 * Whether a card answers for its own proof: a waiver, or a check that this
 * board did not write. Such a card needs nothing from the repo's check and
 * gets nothing written over it.
 */
export function ownProof(metadata: Metadata): boolean {
  if (metaText(metadata, CHECK_WAIVER_KEY) !== "") return true;
  return metaText(metadata, CHECK_KEY) !== "" && !markedAuto(metadata);
}

/**
 * What to write on a card as it is made ready, given the check that applies
 * to its repo now. Empty when the card should be left as it is.
 *
 * A check from the repo's own Pi settings is not written: pi-workgraph
 * applies that one itself, and a copy on the card would outrank a later
 * edit of the file. So when that is what applies (or nothing does), a check
 * this board wrote earlier is taken off again.
 */
export function checkStamp(
  metadata: Metadata,
  check: ProjectCheck | null,
): Record<string, string | boolean> {
  if (ownProof(metadata)) return {};
  if (check && check.source !== "settings")
    return { [CHECK_KEY]: check.command, [CHECK_AUTO_KEY]: true };
  return metaText(metadata, CHECK_KEY) !== ""
    ? { [CHECK_KEY]: "", [CHECK_AUTO_KEY]: false }
    : {};
}

/** pi-workgraph's reason when a run reached its check gate with no check. */
export function isMissingCheckReason(reason: string | null): boolean {
  return reason !== null && /\bno check command\b/i.test(reason);
}
