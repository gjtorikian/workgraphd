/** A draft of the check for a task that has none.
 *
 * The host does not start a task without a check. When detection finds
 * nothing, the host asks the operator for a command. This module writes a
 * draft of that command from the request and from the linked PR. The operator
 * accepts the draft or types a different command. The host never runs a draft
 * that the operator did not accept.
 *
 * Three sources feed a draft, and each has a limit:
 *
 *   request    the operator's words select the kinds of check
 *   PR checks  the names of the failed checks select more kinds, but only
 *              when the request refers to CI
 *   PR files   the paths select the packages
 *
 * PR text never enters the command. A check name is a keyword only. A path
 * selects a package directory after the same tests as for review edits. The
 * command runs only fixed script names from each package manifest. */
import { detectCheck } from "../../shared/check.ts";
import { packageCheck } from "./reviewPackageCheck.ts";

export interface DraftEvidence {
  /** The complete file list of the linked PR. */
  changedPaths?: readonly string[];
  /** The names of the failed checks on the linked PR. Untrusted text. */
  failing?: readonly string[];
}

export interface CheckDraft {
  /** One line for the shell. It installs what a clean checkout needs. */
  command: string;
  /** The scripts in the draft, for the question that the operator reads. */
  covers: string;
}

type Kind = "format" | "lint" | "types" | "build" | "test";

/** The kinds of check, in run order. The fast kinds come first.
 * `scripts` lists the script names that only report. A script that changes
 * files is not a proof, because it passes on every input. */
const KINDS: readonly {
  kind: Kind;
  words: RegExp;
  scripts: readonly string[];
}[] = [
  {
    kind: "format",
    words: /\b(?:format(?:s|ted|ting|ter)?|fmt|prettier|oxfmt)\b/i,
    scripts: [
      "ci:format",
      "format:check",
      "format:ci",
      "fmt:check",
      "check:format",
      "prettier:check",
    ],
  },
  {
    kind: "lint",
    words: /\b(?:lint(?:s|ed|ing|er)?|eslint|oxlint)\b/i,
    scripts: ["ci:lint", "lint:check", "lint:ci", "check:lint"],
  },
  {
    kind: "types",
    words: /\b(?:type[- ]?check(?:s|ed|ing)?|type errors?|tsc)\b/i,
    scripts: ["typecheck", "type-check", "check:types", "ci:typecheck", "tsc"],
  },
  { kind: "build", words: /\bbuild(?:s|ing)?\b/i, scripts: ["build"] },
  { kind: "test", words: /\b(?:tests?|specs?)\b/i, scripts: ["test"] },
];

// The request refers to the PR's checks, not to one kind of check.
const CI = /\b(?:ci|checks?|green|pipeline)\b/i;

/** The kinds of check that a request asks for, in run order. */
export function checkKinds(
  request: string,
  failing: readonly string[] = [],
): Kind[] {
  // A link is an address. Its words are not part of the request.
  const text = request.replace(/https?:\/\/\S+/gi, " ");
  const found = new Set<Kind>();
  for (const { kind, words } of KINDS) if (words.test(text)) found.add(kind);
  if (CI.test(text))
    for (const name of failing)
      for (const { kind, words } of KINDS)
        if (words.test(name)) found.add(kind);
  return KINDS.map(({ kind }) => kind).filter((kind) => found.has(kind));
}

function scriptBody(manifest: unknown, name: string): string | null {
  const scripts =
    manifest && typeof manifest === "object"
      ? (manifest as { scripts?: unknown }).scripts
      : undefined;
  if (!scripts || typeof scripts !== "object" || !Object.hasOwn(scripts, name))
    return null;
  const body = (scripts as Record<string, unknown>)[name];
  return typeof body === "string" && body.trim() !== "" ? body : null;
}

// `lint` and `format` report in some packages and write in others. Use the
// bare name only when the script text shows a report.
const WRITES = /(?:--fix\b|--write\b|\bwrite\b)/;

/** The script in one package that does one kind of check, or null. */
function scriptFor(manifest: unknown, kind: Kind): string | null {
  if (kind === "test")
    return detectCheck({ files: new Set(), packageJson: manifest })
      ? "test"
      : null;
  const entry = KINDS.find((k) => k.kind === kind)!;
  const named = entry.scripts.find((name) => scriptBody(manifest, name));
  if (named) return named;
  if (kind === "lint" || kind === "format") {
    const body = scriptBody(manifest, kind);
    if (!body || WRITES.test(body)) return null;
    return kind === "lint" || /--check\b/.test(body) ? kind : null;
  }
  return null;
}

/**
 * A draft of the check for one task. Null when there is not sufficient
 * evidence: no complete PR file list, or a changed package without a script
 * for the request.
 */
export async function draftCheck(
  root: string,
  request: string,
  evidence: DraftEvidence | undefined,
): Promise<CheckDraft | null> {
  const files = evidence?.changedPaths;
  if (!files?.length) return null;
  const asked = checkKinds(request, evidence?.failing);
  // A request that names no kind gets the same proof as a review edit.
  const kinds: Kind[] = asked.length ? asked : ["test"];
  const covered = new Map<string, readonly string[]>();
  // A lint or a format check reads source files only. Every other kind can
  // need the built output of a dependency.
  let build = false;
  const found = await packageCheck(
    root,
    files,
    (manifest, dir) => {
      const scripts: string[] = [];
      for (const kind of kinds) {
        const name = scriptFor(manifest, kind);
        if (!name) continue;
        scripts.push(name);
        if (kind !== "format" && kind !== "lint") build = true;
      }
      if (!scripts.length) return null;
      covered.set(dir, scripts);
      return scripts;
    },
    { build: () => build },
  );
  if (!found) return null;
  const parts = [...covered]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dir, scripts]) => dir + " (" + scripts.join(", ") + ")");
  const covers = parts.join(", ");
  return {
    command: found.command,
    covers: covers.length <= 120 ? covers : parts.length + " packages",
  };
}
