import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { HttpError } from "../httpError.ts";
import type { Registry } from "../registry.ts";
import { resolveRepoRoot } from "../store.ts";
import { piEnv } from "../piEnv.ts";
import { hash, type Target } from "./journal.ts";
import { pullLinks } from "./slackReview.ts";
import { repository } from "./projects.ts";
import {
  workspaceConfig,
  directory,
  words,
  namedReviewWorkspace,
  namedWorkspaces,
} from "./workspaces.ts";
import { parsePullRequestUrl } from "../../shared/pullRequest.ts";

export const TASKS = "tasks";
export type PlanRequest = {
  reviewTarget?: Target;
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
  // Pi's built-in --tools list alone can leave MCP tools enabled. Resolve
  // operator-supplied Slack links on the host before starting a worker.
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--no-context-files",
  "--no-approve",
];
function catalog(
  registry: Registry,
  options: ReturnType<typeof workspaceConfig>,
) {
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

// Project subscriptions take precedence in View.targets. For other reviews,
// resolve only explicit aliases by exact owner/repo. Never infer from a name,
// search roots, the contributor's fork or the text of the patch.
export function reviewPlan(
  registry: Registry,
  url: string,
  subscription?: string,
) {
  const ref = parsePullRequestUrl(url);
  if (!ref) throw new HttpError(400, "Expected a GitHub PR URL.");
  const match = subscription
    ? registry.list().find((p) => p.id === subscription)
    : namedReviewWorkspace(ref.repository);
  if (
    subscription &&
    (!match ||
      repository(match.path)?.toLowerCase() !== ref.repository.toLowerCase())
  )
    throw new HttpError(409, "Review checkout changed. Preview again.");
  return bind(registry, {
    description: "Review " + url,
    paths: match ? [match.path] : [],
    readOnly: true,
  });
}

// A PR names a GitHub repository, irrespective of where it was cloned.
// Keep comparisons in the multi-workspace resolver and let explicit paths win.
function directPull(description: string) {
  const links = pullLinks(description);
  if (links.length !== 1) return;
  const ref = parsePullRequestUrl(links[0]!);
  if (!ref) return;
  const request = description
    .trim()
    .replace(/^--cwd(?:=|\s+)(?:"[^"]+"|'[^']+'|\S+)\s+/, "")
    .replace(/^(?:(?:can|could|would) you |please )+/i, "");
  const rest = request.replace(links[0]!, "<PR>");
  if (!rest.includes("<PR>")) return;
  // A request to change the PR names it as the place of the work: the PR is
  // the object of the verb, or it follows a word of place at the end of the
  // request. A link in any other position is a reference only.
  const edit =
    /^(?:(?:get|make) <PR> (?:green|pass)|(?:fix|repair) <PR>|(?:fix|repair|resolve|address)\b[^<]{1,300}?\b(?:on|for|in|at|here)\s+<PR>)[.!]?$/i.test(
      rest,
    );
  // An incidental link must never redirect a task to a different project.
  if (
    !edit &&
    /\b(compare|contrast|across|between|versus|vs|both|and|with|differences?)\b/i.test(
      rest,
    )
  )
    return;
  const readOnly =
    !edit &&
    /^(?:why|what|how|explain|diagnose|inspect|investigate|tell me why)\b/i.test(
      rest,
    );
  if (!readOnly && !edit) return;
  return {
    ...ref,
    readOnly,
    failure:
      readOnly && /\b(?:fail(?:s|ed|ing|ures?)?|broken|red)\b/i.test(rest),
  };
}

// No network access during planning. Only an explicit failure question about
// a single PR in the selected checkout can request check data when started.
export function failureQuestion(plan: RunAction) {
  if (plan.mode !== "inspect" || plan.paths.length !== 1) return;
  const ref = directPull(plan.description);
  if (
    ref?.failure &&
    repository(plan.paths[0]!)?.toLowerCase() === ref.repository.toLowerCase()
  )
    return ref.url;
}

// A request to change one PR, in a one-off checkout of the PR's repository.
// Such a task starts from the PR head, not from the commit that the checkout
// has now. No network access here: the host reads the head on submission.
export function pullFix(plan: RunAction) {
  // A task that waits for another task keeps the usual base.
  if (
    plan.mode !== "workflow" ||
    plan.projectId ||
    plan.paths.length !== 1 ||
    plan.after?.length
  )
    return;
  const ref = directPull(plan.description);
  if (
    ref &&
    !ref.readOnly &&
    repository(plan.paths[0]!)?.toLowerCase() === ref.repository.toLowerCase()
  )
    return ref.url;
}

function knownCheckouts(
  registry: Registry,
  repos: ReadonlyMap<string, string>,
  name: string,
) {
  const key = name.toLowerCase();
  const projects = registry
    .list()
    .filter((p) => repos.get(p.id)?.toLowerCase() === key);
  if (projects.length) {
    // The index avoids running git in every checkout on every preview.
    // Revalidate only exact matches in case a remote changed since startup.
    for (const p of projects) {
      if (repository(p.path)?.toLowerCase() !== key)
        throw new HttpError(
          409,
          "Registered repository changed. Specify the checkout with --cwd.",
        );
    }
    return projects.map((p) => p.path);
  }
  return [
    ...new Set(
      namedWorkspaces()
        .filter((w) => w.githubRepository?.toLowerCase() === key)
        .map((w) => w.path),
    ),
  ];
}

export async function planTasks(
  registry: Registry,
  req: PlanRequest,
  repos: ReadonlyMap<string, string>,
) {
  let choices: string[][] = [req.paths ?? []];
  const pr = req.scratch ? undefined : directPull(req.description);
  let readOnly = req.readOnly || pr?.readOnly;
  if (!req.paths?.length && !req.scratch) {
    if (pr) {
      const roots = knownCheckouts(registry, repos, pr.repository);
      if (roots.length > 30)
        throw new HttpError(
          409,
          "Too many matches. Specify a path with --cwd.",
        );
      if (roots.length)
        return roots.map((root) =>
          proposal(registry, { ...req, paths: [root], readOnly }),
        );
    }
    const options = workspaceConfig();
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
              '. Add "dir is at ~/path" to the task or use --cwd PATH.',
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
  return choices.map((paths) =>
    proposal(registry, { ...req, paths, readOnly }),
  );
}

function proposal(registry: Registry, req: PlanRequest) {
  const action = bind(registry, req);
  const paths = action.paths;
  const pull = pullFix(action);
  const label =
    action.mode === "workflow"
      ? action.projectId
        ? "Project workflow · review locally · PR by request"
        : pull
          ? "One-off workflow · head of PR #" +
            pull.split("/").at(-1) +
            " · review locally · push to the PR by request"
          : "One-off workflow · " +
            (action.baseBranch ?? "detached HEAD") +
            " @ " +
            action.baseCommit!.slice(0, 8) +
            " · review locally" +
            (action.githubRepository && action.baseBranch
              ? " · PR by request"
              : "")
      : action.mode === "inspect"
        ? failureQuestion(action)
          ? "Read-only inspection · GitHub checks and failure excerpts"
          : "Read-only inspection"
        : paths.length
          ? "Pi in checkout · can edit"
          : "Pi in private task directory";
  return {
    label,
    location: action.paths.join(" + ") || "New task directory",
    action,
  };
}
