import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { HttpError } from "../httpError.ts";
import { registryPath, type Registry } from "../registry.ts";
import { resolveRepoRoot } from "../store.ts";
import { piEnv } from "../piEnv.ts";
import { hash } from "./journal.ts";
import { checkoutPath, repository } from "./projects.ts";

export const TASKS = "tasks";
export type PlanRequest = {
  description: string;
  paths?: string[];
  scratch?: boolean;
  readOnly?: boolean;
  after?: string[];
};
export type RunAction = {
  kind: "run";
  description: string;
  paths: string[];
  mode: "workflow" | "standalone" | "inspect";
  workspaceVersion: string;
  projectId?: string;
  baseCommit?: string;
  baseBranch?: string;
  githubRepository?: string;
  after?: string[];
};
export const taskFlags = [
  "-p",
  "--no-session",
  "--no-extensions",
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--no-context-files",
  "--no-approve",
];
function directory(input: string) {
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
function config() {
  const file = path.join(path.dirname(registryPath()), "workspaces.json");
  const defaults = {
    roots: process.env.WORKGRAPHD_SANDBOX
      ? [process.env.WORKGRAPHD_SANDBOX]
      : ["~/Developer", "~/src", "~/code"],
    aliases: {} as Record<string, string>,
  };
  if (!fs.existsSync(file)) return defaults;
  try {
    const data = { ...defaults, ...JSON.parse(fs.readFileSync(file, "utf8")) };
    if (
      !Array.isArray(data.roots) ||
      data.roots.some((x: unknown) => typeof x !== "string") ||
      !data.aliases ||
      typeof data.aliases !== "object" ||
      Object.values(data.aliases).some((x) => typeof x !== "string")
    )
      throw Error();
    return data as typeof defaults;
  } catch {
    throw new HttpError(503, "Check workspaces.json on the work host.");
  }
}
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\d]+/gu, " ")
    .trim();
function catalog(registry: Registry, options: ReturnType<typeof config>) {
  const entries = new Map<string, Set<string>>();
  function add(input: string, alias?: string) {
    try {
      const root = directory(input),
        names = entries.get(root) ?? new Set<string>();
      names.add(words(path.basename(root)));
      names.add(
        words(path.basename(path.dirname(root)) + "/" + path.basename(root)),
      );
      if (alias) names.add(words(alias));
      entries.set(root, names);
    } catch {
      /* Unavailable checkouts cannot be proposed. */
    }
  }
  for (const e of registry.list()) add(e.path, e.name);
  for (const [name, location] of Object.entries(options.aliases))
    add(location, name);
  // Never follow directory symlinks or descend into a checkout.
  let remaining = 2000;
  function scan(parent: string, depth: number) {
    if (!depth || remaining <= 0) return;
    let dirs: fs.Dirent[];
    try {
      dirs = fs.readdirSync(parent, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirs) {
      if (
        !d.isDirectory() ||
        d.name.startsWith(".") ||
        ["node_modules", "vendor", "target", "dist", "build"].includes(d.name)
      )
        continue;
      if (--remaining < 0) return;
      const next = path.join(parent, d.name);
      if (fs.existsSync(path.join(next, ".git"))) add(next);
      else scan(next, depth - 1);
    }
  }
  for (const input of options.roots)
    try {
      scan(directory(input), 3);
    } catch {
      /* An optional search root may be missing. */
    }
  return entries;
}

// Pi extracts names from the request. It never supplies executable paths,
// command text, or a selection outside the host's own local inventory.
async function infer(description: string) {
  const prompt =
    'Return JSON only {"names":["literal repository name"],"readOnly":false}. Extract only the local repositories the user wants to work in. Keep each name as written, including organization when given. For comparisons include all repositories. Use [] for general tasks such as writing or research. Set readOnly true for inspecting local code with no changes, false otherwise. Do not perform the task. User request follows as JSON.\n' +
    JSON.stringify(description);
  const raw = await new Promise<string>((resolve, reject) => {
    const proc = spawn(
      "pi",
      [...taskFlags, "--no-tools", "--thinking", "minimal"],
      {
        cwd: process.env.WORKGRAPHD_STATE_DIR,
        env: piEnv(),
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 25000,
        killSignal: "SIGKILL",
      },
    );
    let out = "";
    proc.stdout.setEncoding("utf8").on("data", (s: string) => {
      out += s;
      if (out.length > 8192) proc.kill("SIGKILL");
    });
    proc.on("error", reject);
    proc.on("close", (code) => (code === 0 ? resolve(out) : reject(Error())));
    proc.stdin.on("error", () => {});
    proc.stdin.end(prompt);
  });
  const value = JSON.parse(
    raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""),
  );
  if (
    !Array.isArray(value.names) ||
    value.names.length > 6 ||
    typeof value.readOnly !== "boolean" ||
    value.names.some(
      (x: unknown) => typeof x !== "string" || !words(x) || x.length > 150,
    )
  )
    throw Error();
  return value as { names: string[]; readOnly: boolean };
}

// Only a writable, unsubscribed Git checkout needs a private coordinator.
// Pin the committed snapshot and destination so a later confirmation cannot
// be redirected by a branch switch or by replacing the repository.
function checkoutSnapshot(root: string) {
  if (!fs.existsSync(path.join(resolveRepoRoot(root), ".git"))) return;
  function git(...args: string[]) {
    return execFileSync("git", ["--no-replace-objects", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
  }
  let baseCommit: string, top: string;
  try {
    top = fs.realpathSync(git("rev-parse", "--show-toplevel"));
    baseCommit = git("rev-parse", "--verify", "HEAD^{commit}");
  } catch {
    throw new HttpError(
      409,
      "Choose a Git checkout with a committed HEAD, or inspect with --read-only.",
    );
  }
  if (top !== root)
    throw new HttpError(
      409,
      "Choose the checkout root for implementation, or use --read-only.",
    );
  let baseBranch: string | undefined;
  try {
    baseBranch = git("symbolic-ref", "--quiet", "--short", "HEAD");
  } catch {
    // A detached checkout can still produce a local result.
  }
  return { baseCommit, baseBranch, githubRepository: repository(root) };
}

export function bind(registry: Registry, req: PlanRequest): RunAction {
  const paths = [...new Set((req.paths ?? []).map(directory))];
  if (req.scratch && paths.length)
    throw new HttpError(400, "Choose a directory or scratch.");
  const projects = registry.list();
  const identities = paths.map((root) => {
    const st = fs.statSync(root);
    const base = resolveRepoRoot(root);
    const entry = projects.find(
      (e) => e.path === root || resolveRepoRoot(e.path) === base,
    );
    if (entry && entry.path !== root && !req.readOnly && paths.length === 1)
      throw new HttpError(
        409,
        "Use the subscribed checkout root or inspect with --read-only.",
      );
    return [root, st.dev, st.ino, repository(root), entry?.id] as const;
  });
  const projectId =
    identities.length === 1 && !req.readOnly ? identities[0]![4] : undefined;
  const snapshot =
    !projectId && !req.readOnly && paths.length === 1
      ? checkoutSnapshot(paths[0]!)
      : undefined;
  const mode =
    projectId || snapshot
      ? "workflow"
      : req.readOnly || paths.length > 1
        ? "inspect"
        : "standalone";
  if (projectId && req.after?.length)
    throw new HttpError(
      400,
      "Task dependencies are available for standalone runs.",
    );
  return {
    kind: "run",
    description: req.description,
    paths,
    mode,
    workspaceVersion: snapshot
      ? hash(identities, mode, snapshot)
      : hash(identities, mode),
    ...snapshot,
    ...(projectId ? { projectId } : {}),
    ...(req.after?.length ? { after: req.after } : {}),
  };
}

export async function planTasks(registry: Registry, req: PlanRequest) {
  let choices: string[][] = [req.paths ?? []];
  let readOnly = req.readOnly;
  if (!req.paths?.length && !req.scratch) {
    const options = config();
    // Match longer names first so "widget" cannot also match "widget-api".
    let phrase = " " + words(req.description) + " ";
    const direct: string[] = [];
    function collect(names: string[]) {
      for (const name of names.sort(
        (a, b) => words(b).length - words(a).length,
      )) {
        const key = words(name);
        if (!key || !phrase.includes(" " + key + " ")) continue;
        direct.push(name);
        phrase = phrase.replaceAll(" " + key + " ", " ");
      }
    }
    collect(Object.keys(options.aliases));
    let inventory: ReturnType<typeof catalog> | undefined;
    if (
      direct.length &&
      /\b(compare|contrast|across|between|versus|vs|both|and|with|differences?)\b/i.test(
        req.description,
      )
    ) {
      // An alias can share a request with a checkout that has no alias.
      inventory = catalog(registry, options);
      collect([
        ...new Set([...inventory.values()].flatMap((names) => [...names])),
      ]);
    }
    // A literal alias is an explicit host preference and needs no model.
    const intent = direct.length
      ? {
          names: direct,
          readOnly:
            /\b(compare|contrast|versus|vs|differences?|inspect|explain|summarize)\b/i.test(
              req.description,
            ),
        }
      : await infer(req.description).catch(() => {
          throw new HttpError(
            503,
            "Could not infer a workspace. Use --cwd PATH or --scratch.",
          );
        });
    if (intent.names.length) {
      readOnly = readOnly || intent.readOnly;
      const entries = inventory ?? catalog(registry, options);
      for (const name of intent.names) {
        const key = words(name),
          alias = Object.keys(options.aliases).find((a) => words(a) === key);
        let matches = alias
          ? [directory(options.aliases[alias]!)]
          : [...entries].filter(([, names]) => names.has(key)).map(([p]) => p);
        if (!matches.length) {
          const terms = key
            .split(" ")
            .filter(
              (x) => !["monorepo", "repo", "repository", "sdk"].includes(x),
            );
          if (terms.length)
            matches = [...entries]
              .filter(([, names]) =>
                [...names].some((n) =>
                  terms.every((t) => n.split(" ").includes(t)),
                ),
              )
              .map(([p]) => p);
        }
        if (!matches.length)
          throw new HttpError(
            409,
            "No local match for " +
              name +
              ". Supply --cwd or choose --scratch.",
          );
        if (choices.length * matches.length > 30)
          throw new HttpError(
            409,
            "Too many matches. Specify a path or a more precise name.",
          );
        choices = choices.flatMap((c) => matches.map((m) => [...c, m]));
      }
    }
  }
  return choices.map((paths) => {
    const action = bind(registry, { ...req, paths, readOnly });
    const label =
      action.mode === "workflow"
        ? action.projectId
          ? "Project workflow · review locally · PR by request"
          : "One-off workflow · " +
            (action.baseBranch ?? "detached HEAD") +
            " @ " +
            action.baseCommit!.slice(0, 8) +
            " · review locally" +
            (action.githubRepository && action.baseBranch
              ? " · PR by request"
              : "")
        : action.mode === "inspect"
          ? "Read-only inspection"
          : paths.length
            ? "Pi in checkout · can edit"
            : "Pi in private task directory";
    return {
      label,
      location: action.paths.join(" + ") || "New task directory",
      action,
    };
  });
}
