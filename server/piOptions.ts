/** Ask the installed Pi CLI, so custom models, credentials, and new thinking
 * levels follow the same configuration/version as the user's terminal. These
 * informational commands never start an agent session or send a prompt. */
import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { stripVTControlCharacters } from "node:util";
import type { PiOptions } from "../shared/types.ts";
import { piEnv } from "./piEnv.ts";
import { piAgentDir } from "./piSettings.ts";
import { HttpError } from "./workgraph.ts";

const execFileAsync = promisify(execFile);

export function parsePiOptions(
  modelOutput: string,
  helpOutput: string,
): PiOptions {
  const lines = stripVTControlCharacters(modelOutput).split(/\r?\n/);
  const header = lines.findIndex((line) =>
    /^provider\s+model\s+context\s+max-out\s+thinking\s+images\s*$/.test(
      line.trim(),
    ),
  );
  const models: PiOptions["models"] = [];
  if (header < 0 && !lines.some((line) => /No models available/i.test(line))) {
    throw new Error("Unrecognized Pi model list");
  }
  for (const line of header < 0 ? [] : lines.slice(header + 1)) {
    if (!line.trim()) continue;
    const match = line
      .trim()
      .match(/^(\S+)\s+(\S+)\s+\S+\s+\S+\s+(yes|no)\s+(yes|no)$/);
    if (!match) throw new Error("Unrecognized Pi model row");
    const [, provider, id] = match as [string, string, string];
    models.push({ provider, id });
  }
  const levels = stripVTControlCharacters(helpOutput)
    .match(/--thinking\s+<level>[^\n]*?level:\s*([^\r\n]+)/)?.[1]
    ?.split(",")
    .map((level) => level.trim());
  if (!levels?.length || levels.some((level) => !/^[a-z]+$/.test(level))) {
    throw new Error("Unrecognized Pi thinking levels");
  }
  return { models, thinkingLevels: levels };
}

let pending: Promise<PiOptions> | undefined;

/** Coalesce simultaneous page loads, but let Refresh re-read Pi's config. */
export function getPiOptions(): Promise<PiOptions> {
  if (pending) return pending;
  pending = (async () => {
    try {
      const options = {
        // Executors are machine-wide; don't discover a repo's extensions.
        cwd: os.homedir(),
        env: piEnv({
          PI_CODING_AGENT_DIR: piAgentDir(),
          PI_SKIP_VERSION_CHECK: "1",
          NO_COLOR: "1",
        }),
        timeout: 30_000,
        killSignal: "SIGKILL" as const,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8" as const,
      };
      const results = await Promise.allSettled([
        execFileAsync("pi", ["--list-models"], options),
        execFileAsync("pi", ["--help"], options),
      ]);
      const [models, help] = results;
      if (models.status === "rejected" || help.status === "rejected") {
        throw new Error("Pi command failed");
      }
      return parsePiOptions(models.value.stdout, help.value.stdout);
    } catch {
      // CLI diagnostics can include provider configuration. Don't expose them
      // through HTTP; give the user the exact commands to diagnose locally.
      throw new HttpError(
        503,
        "Could not load Pi options. Check that pi --list-models and pi --help work, then Refresh.",
      );
    }
  })().finally(() => {
    pending = undefined;
  });
  return pending;
}
