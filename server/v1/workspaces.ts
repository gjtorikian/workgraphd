import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { registryPath } from "../registry.ts";
import { HttpError } from "../httpError.ts";
import { localGitEnv } from "../review-source-extension.ts";
import { hash } from "./journal.ts";
import { checkoutPath, repository } from "./projects.ts";

export function directory(input: string) {
  const root = checkoutPath(input);
  if (!fs.statSync(root).isDirectory() || /[\x00-\x1f\x7f]/.test(root))
    throw new HttpError(400, "Choose an existing directory.");
  const sandbox = process.env.WORKGRAPHD_SANDBOX;
  if (
    sandbox &&
    root !== fs.realpathSync(sandbox) &&
    !root.startsWith(fs.realpathSync(sandbox) + path.sep)
  )
    throw new HttpError(403, "Outside the work host sandbox.");
  return root;
}
export const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\d]+/gu, " ")
    .trim();

const file = () => path.join(path.dirname(registryPath()), "workspaces.json");
type WorkspaceFile = { roots?: string[]; aliases?: Record<string, string> };

function readConfig(): WorkspaceFile {
  if (!fs.existsSync(file())) return {};
  try {
    const data = JSON.parse(fs.readFileSync(file(), "utf8"));
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      (data.roots !== undefined &&
        (!Array.isArray(data.roots) ||
          data.roots.some((x: unknown) => typeof x !== "string"))) ||
      (data.aliases !== undefined &&
        (!data.aliases ||
          typeof data.aliases !== "object" ||
          Array.isArray(data.aliases) ||
          Object.values(data.aliases).some((x) => typeof x !== "string")))
    )
      throw Error();
    return data;
  } catch {
    throw new HttpError(503, "Check workspaces.json on the work host.");
  }
}

export function workspaceConfig() {
  const data = readConfig();
  return {
    roots:
      data.roots ??
      (process.env.WORKGRAPHD_SANDBOX
        ? [process.env.WORKGRAPHD_SANDBOX]
        : ["~/Developer", "~/src", "~/code"]),
    aliases: data.aliases ?? {},
  };
}

// A subdirectory can inherit its parent's origin. Only the actual checkout
// root is eligible. This reads local Git metadata and never contacts GitHub.
function checkout(input: string) {
  const root = directory(input);
  try {
    const top = execFileSync(
      "git",
      [
        "--no-replace-objects",
        "rev-parse",
        "--show-toplevel",
        "--verify",
        "HEAD^{commit}",
      ],
      {
        cwd: root,
        env: localGitEnv(),
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    if (fs.realpathSync(top.split("\n")[0]!) === root) return root;
  } catch {
    // Report the same actionable error for a missing or unusable Git checkout.
  }
  throw new HttpError(400, "Choose the root of a Git checkout with a commit.");
}

// This is deliberately separate from task search. A search root never grants
// an incoming PR access to the checkouts beneath it.
export function namedWorkspaces() {
  const roots = new Map<string, Set<string>>();
  const rows = Object.entries(workspaceConfig().aliases).map(
    ([name, input]) => {
      const version = hash(name, input);
      try {
        const root = checkout(input);
        const githubRepository = repository(root);
        if (githubRepository) {
          const key = githubRepository.toLowerCase();
          const paths = roots.get(key) ?? new Set<string>();
          paths.add(root);
          roots.set(key, paths);
        }
        return { name, path: root, version, githubRepository, available: true };
      } catch {
        return {
          name,
          path: input,
          version,
          githubRepository: undefined,
          available: false,
        };
      }
    },
  );
  return rows.map((row) => ({
    ...row,
    review:
      !!row.githubRepository &&
      roots.get(row.githubRepository.toLowerCase())?.size === 1,
  }));
}

export function namedReviewWorkspace(repo: string) {
  return namedWorkspaces().find(
    (w) => w.review && w.githubRepository?.toLowerCase() === repo.toLowerCase(),
  );
}

// Only explicit membership commands write this file. Preserve extra keys and
// custom roots. Losing the original file would also lose manual aliases.
export function changeWorkspace(
  name: string,
  change: { path: string } | { version: string },
) {
  const target = file(),
    data = readConfig();
  if (fs.existsSync(target) && !fs.lstatSync(target).isFile())
    throw new HttpError(409, "Edit the linked workspaces.json file directly.");
  const aliases = new Map(Object.entries(data.aliases ?? {}));
  if ("path" in change) {
    if (!words(name) || name.trim() !== name || /[\x00-\x1f\x7f]/.test(name))
      throw new HttpError(400, "Choose a non-empty workspace name.");
    if ([...aliases.keys()].some((other) => words(other) === words(name)))
      throw new HttpError(
        409,
        "Workspace name in use. Choose another name or remove it first.",
      );
    aliases.set(name, checkout(change.path));
  } else {
    if (!aliases.has(name) || hash(name, aliases.get(name)) !== change.version)
      throw new HttpError(409, "Workspace changed. List workspaces again.");
    aliases.delete(name);
  }
  data.aliases = Object.fromEntries(aliases);
  const tmp = target + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(tmp, target);
  } catch {
    fs.rmSync(tmp, { force: true });
    throw new HttpError(503, "Could not save workspaces.json.");
  }
}
