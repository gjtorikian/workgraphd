/**
 * What the one-shot Pi sessions this server starts have in common. Today
 * that is the pull request reviewer.
 */
import fs from "node:fs/promises";
import { resolveTier, type ModelRef } from "../shared/tiers.ts";
import { getPiOptions } from "./piOptions.ts";
import { effectiveTier, userSettingsPath } from "./piSettings.ts";

/**
 * Runs tasks one at a time, in the order they were handed over. Whatever
 * shares a lane never has two headless model sessions going at once: each is
 * a full agent run on the machine the board lives on.
 */
export type Lane = <T>(task: () => Promise<T>) => Promise<T>;

export function createLane(): Lane {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** The settings read is per job; a short TTL keeps a batch from re-reading
 * the file while still noticing an install. */
const EXTENSION_TTL_MS = 60_000;

/**
 * Whether pi-workgraph is installed, cached briefly.
 *
 * `--workgraph-dispatch=false` keeps a one-shot from starting the coordinator
 * and claiming ready work out from under the human. It can only be passed
 * when the extension is actually installed — pi rejects an unknown flag and
 * the whole run dies at startup. Substring scan of the configured packages,
 * and a missing/unparseable file means not installed, exactly as runs.ts's
 * preflight reads the same file.
 *
 * A factory, so the cache lives with whoever asked: a fresh queue per test
 * cannot inherit an answer from the test before it.
 */
export function createWorkgraphCheck(): () => Promise<boolean> {
  let cache: { at: number; installed: boolean } | null = null;
  return async () => {
    const now = Date.now();
    if (cache && now - cache.at < EXTENSION_TTL_MS) return cache.installed;
    let installed = false;
    try {
      const parsed: unknown = JSON.parse(
        await fs.readFile(userSettingsPath(), "utf8"),
      );
      const packages =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as { packages?: unknown }).packages
          : undefined;
      installed =
        Array.isArray(packages) &&
        packages.some(
          (entry) =>
            typeof entry === "string" && entry.includes("pi-workgraph"),
        );
    } catch {
      // No readable settings means no packages, which means not installed.
    }
    cache = { at: now, installed };
    return installed;
  };
}

/**
 * The tier a run in this repo would use for `role`, as pi flags — so a
 * one-shot session runs on the same model the workflow would give that role.
 *
 * pi-workgraph resolves a `*` glob against the session's model registry; a
 * bare `pi -p` has no such step, so the glob is resolved here by the same
 * newest-wins rule. A glob that matches nothing is an error rather than a
 * silent fall back to pi's default model, which can be a far more expensive
 * one than the tier asked for. No tier at all is not an error: the role is
 * simply untiered.
 */
export async function tierModelArgs(
  repoPath: string,
  role: string,
  listModels: () => Promise<readonly ModelRef[]> = async () =>
    (await getPiOptions()).models,
): Promise<string[]> {
  const tier = await effectiveTier(repoPath, role);
  if (!tier) return [];
  let model = tier.model;
  if (model.includes("*")) {
    const resolved = resolveTier(await listModels(), model).model;
    if (!resolved)
      throw new Error(
        `${role.charAt(0).toUpperCase()}${role.slice(1)} tier '${model}' matches no installed model; fix it in Settings.`,
      );
    model = resolved;
  }
  return [
    "--model",
    model,
    ...(tier.thinking ? ["--thinking", tier.thinking] : []),
  ];
}
