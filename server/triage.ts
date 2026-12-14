/**
 * Triage: which new work can skip its plan.
 *
 * Everything on this board is planned, built, then reviewed. A plan costs a
 * model run, and for low priority work (checking a pull request, a small
 * contained change) it buys little. So as work arrives, a classifier model
 * is asked whether it is low or high priority, and low priority work goes
 * straight to being built. It is still reviewed.
 *
 * Pi makes the call, in a one-shot session that loads one extension
 * (server/triage-extension.ts) and never reaches a model turn. Pi already
 * holds a Cloudflare login, so this server has no key and no setting for one.
 *
 * Triage only ever removes a step, so no answer means no change: with Pi
 * missing, no classifier logged in, or a slow reply, the work is planned like
 * everything else.
 */
import { spawn, type SpawnOptions } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { piEnv } from "./piEnv.ts";
import {
  TRIAGE_JOB_ENV,
  TRIAGE_RESULT_ENV,
  type TriageJob,
  type TriageResult,
} from "./triage-extension.ts";

/** Metadata left on a card: what triage made of it, and how sure it was. */
export const TRIAGE_KEY = "pwui_triage";
export const TRIAGE_LOW_KEY = "pwui_triage_low";

/**
 * At or above this chance of "low", work skips its plan. Past even odds on
 * purpose: an unneeded plan costs one model run, a missing one can cost a
 * wrong build.
 */
export const SKIP_PLAN_AT = 0.6;

/** A triage session is a process start and a few short requests. Past this
 * the work is planned instead of making its author wait. */
export const TRIAGE_TIMEOUT_MS = 30_000;
/** What the classifier is shown of a long description. */
export const MAX_DETAILS_CHARS = 8_000;

export const TRIAGE_EXTENSION_PATH = fileURLToPath(
  new URL("./triage-extension.ts", import.meta.url),
);

/** One piece of new work, named by a key the caller chooses. */
export interface TriageWork {
  key: string;
  /** The repo's name: "fix the build" means different things in different
   * places. */
  repo: string;
  title: string;
  description?: string | null;
}

export interface Triage {
  /**
   * The chance each piece of work is low priority, by key. Work the
   * classifier did not answer for is left out. Never throws.
   */
  chances(works: readonly TriageWork[]): Promise<Map<string, number>>;
}

/** Whether work with this chance of being low priority skips its plan. */
export function skipsPlan(chance: number | undefined): boolean {
  return chance !== undefined && chance >= SKIP_PLAN_AT;
}

/** What a triaged card carries, so a surprising verdict can be looked at. */
export function triageMarks(
  chance: number | undefined,
): Record<string, string | number> {
  if (chance === undefined) return {};
  return {
    [TRIAGE_KEY]: skipsPlan(chance) ? "low" : "high",
    [TRIAGE_LOW_KEY]: Math.round(chance * 100) / 100,
  };
}

/** What the classifier is shown. */
export function triageState(work: TriageWork): Record<string, unknown> {
  const details = work.description?.trim();
  return {
    repository: work.repo,
    request: work.title.trim(),
    // A one-line request is its own title; saying it twice adds nothing.
    ...(details && details.toLowerCase() !== work.title.trim().toLowerCase()
      ? { details: details.slice(0, MAX_DETAILS_CHARS) }
      : {}),
  };
}

/** The little of a child process this needs: it is started, it ends, and
 * it can be stopped. Its output is never read. */
export interface TriageChild {
  on(event: "error" | "exit", listener: (...args: unknown[]) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type TriageSpawner = (
  cmd: string,
  args: string[],
  opts: SpawnOptions,
) => TriageChild;

/** "0" or "false" switches triage off: everything is planned. */
function switchedOff(): boolean {
  const raw = process.env.PWUI_TRIAGE?.trim().toLowerCase();
  return raw === "0" || raw === "false";
}

export function createTriage(
  options: {
    spawner?: TriageSpawner;
    log?: (line: string) => void;
    timeoutMs?: number;
  } = {},
): Triage {
  const spawner: TriageSpawner =
    options.spawner ?? ((cmd, args, opts) => spawn(cmd, args, opts));
  const log = options.log ?? ((line: string) => console.error(line));
  const timeoutMs = options.timeoutMs ?? TRIAGE_TIMEOUT_MS;
  /** One line per kind of failure, not one per card. */
  let lastFailure: string | null = null;
  const failed = (why: string): Map<string, number> => {
    if (why !== lastFailure) {
      log(`[pi-workgraph-ui] triage has no answer (${why}); work is planned`);
      lastFailure = why;
    }
    return new Map();
  };

  /** Run pi once over the job. Resolves when it exits, however it exits. */
  function run(env: NodeJS.ProcessEnv): Promise<"exited" | "timeout" | Error> {
    return new Promise((resolve) => {
      let child: TriageChild;
      try {
        child = spawner(
          "pi",
          [
            "-p",
            "--no-session",
            // Nothing but the triage extension: no packages (so no
            // coordinator), no skills, templates, context files or themes.
            "-ne",
            "-ns",
            "-np",
            "-nc",
            "--no-themes",
            "-e",
            TRIAGE_EXTENSION_PATH,
            // The extension handles every input, so this never reaches a
            // model.
            "triage",
          ],
          // A directory with no project settings of its own, and no stdin
          // for pi to wait on.
          { cwd: os.tmpdir(), env, stdio: ["ignore", "ignore", "ignore"] },
        );
      } catch (e) {
        resolve(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      let settled = false;
      const finish = (outcome: "exited" | "timeout" | Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        finish("timeout");
      }, timeoutMs);
      timer.unref?.();
      child.on("error", (err) => finish(err as Error));
      child.on("exit", () => finish("exited"));
    });
  }

  return {
    async chances(works) {
      if (works.length === 0 || switchedOff()) return new Map();
      let dir: string | null = null;
      try {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-triage-"));
        const jobFile = path.join(dir, "job.json");
        const resultFile = path.join(dir, "result.json");
        const job: TriageJob = {
          items: works.map((work) => ({
            key: work.key,
            state: triageState(work),
          })),
        };
        await fs.writeFile(jobFile, JSON.stringify(job), "utf8");

        const outcome = await run(
          piEnv({
            [TRIAGE_JOB_ENV]: jobFile,
            [TRIAGE_RESULT_ENV]: resultFile,
          }),
        );
        if (outcome === "timeout") return failed("pi took too long");
        if (outcome instanceof Error) {
          return failed(
            (outcome as NodeJS.ErrnoException).code === "ENOENT"
              ? "pi is not on the server's PATH"
              : "pi could not be started",
          );
        }

        let result: TriageResult;
        try {
          result = JSON.parse(
            await fs.readFile(resultFile, "utf8"),
          ) as TriageResult;
        } catch {
          return failed("pi wrote no answer");
        }
        const chances = new Map<string, number>();
        for (const work of works) {
          const chance = result.low?.[work.key];
          if (typeof chance === "number" && chance >= 0 && chance <= 1) {
            chances.set(work.key, chance);
          }
        }
        if (chances.size === 0) {
          return failed(
            result.error?.trim() || "the classifier did not answer",
          );
        }
        lastFailure = null;
        return chances;
      } catch {
        return failed("the triage job could not be written");
      } finally {
        if (dir) await fs.rm(dir, { recursive: true, force: true });
      }
    },
  };
}
