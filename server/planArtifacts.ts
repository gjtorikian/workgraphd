import fs from "node:fs/promises";
import path from "node:path";
import type { TimelineEvent } from "../shared/types.ts";
import { piAgentDir } from "./piSettings.ts";
import { HttpError } from "./workgraph.ts";

const MAX_BYTES = 1024 * 1024;
const within = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return (
    relative !== "" &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
};

/** Only read text artifacts actually recorded for this issue's planner.
 * Resolve symlinks before checking the allowed roots. HTTP never accepts a
 * filesystem path, and unrelated files elsewhere on the machine are refused. */
export async function readPlanArtifact(
  repoPath: string,
  events: readonly TimelineEvent[],
  eventId: string,
  index: number,
) {
  const event = events.find(
    (entry) =>
      entry.id === eventId &&
      entry.role === "planner" &&
      entry.label === "run-completed",
  );
  const reference =
    Number.isSafeInteger(index) && index >= 0
      ? event?.artifacts?.[index]
      : undefined;
  if (
    !reference ||
    !path.isAbsolute(reference) ||
    !/\.(?:md|txt)$/i.test(reference)
  ) {
    throw new HttpError(404, "This planner file is unavailable.");
  }
  let file: string;
  try {
    file = await fs.realpath(reference);
  } catch {
    throw new HttpError(
      404,
      "This planner file is no longer available on this machine.",
    );
  }
  const roots = await Promise.all(
    [
      path.join(piAgentDir(), "sessions"),
      path.join(repoPath, ".workgraph"),
      path.join(repoPath, ".pi"),
    ].map((root) => fs.realpath(root).catch(() => null)),
  );
  if (!roots.some((root) => root && within(root, file))) {
    throw new HttpError(
      403,
      "This planner file is outside the project's artifact folders.",
    );
  }
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    if (stat.uid !== process.getuid!() || !stat.isFile())
      throw new HttpError(404, "This planner file is unavailable.");
    if (stat.size > MAX_BYTES)
      throw new HttpError(
        413,
        "This planner file is too large to preview (1 MB limit).",
      );
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > MAX_BYTES)
      throw new HttpError(
        413,
        "This planner file is too large to preview (1 MB limit).",
      );
    return {
      name: path.basename(reference),
      text: buffer.subarray(0, bytesRead).toString("utf8"),
    };
  } finally {
    await handle.close();
  }
}
