import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Issue, TimelineEvent } from "../../shared/types.ts";
import { piAgentDir } from "../piSettings.ts";
import { clean } from "./journal.ts";

const limit = 1024 * 1024;
const outputName =
  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}_[\w.-]+_\d+_output\.md$/i;

// A passing verdict can still have actionable findings. Only expand the
// verdict recorded in the acceptance stamp for this exact run and tree.
export function acceptedReview(i: Issue, events: readonly TimelineEvent[]) {
  const m = i.metadata;
  const stamp = events.findLast(
    (e) => e.proof?.record === "stamp" || e.proof?.record === "stamp-amended",
  );
  if (
    !stamp?.diagnostics ||
    !stamp.workflowRunId ||
    stamp.workflowRunId !== m.workgraph_workflow_run_id
  )
    return;
  try {
    const proof = JSON.parse(stamp.diagnostics);
    if (
      !proof.tree ||
      proof.tree !== m.workgraph_accepted_tree ||
      !proof.verdict?.executionId
    )
      return;
    const verdict = events.findLast(
      (e) =>
        e.kind === "verdict" &&
        e.workflowRunId === stamp.workflowRunId &&
        e.executionId === proof.verdict.executionId &&
        e.detail === m.workgraph_last_verdict &&
        e.detail === proof.verdict.summary,
    );
    if (!verdict?.diagnostics || !verdict.detail) return;
    const data = JSON.parse(verdict.diagnostics);
    if (data.tree !== proof.tree || !Array.isArray(data.findings)) return;
    const parts = [verdict.detail];
    for (const f of data.findings) {
      if (
        !["advisory", "blocking"].includes(f?.severity) ||
        typeof f.criterion !== "string"
      )
        continue;
      parts.push("**" + f.severity + "** · " + f.criterion);
      if (
        typeof f.citation?.path === "string" &&
        Number.isSafeInteger(f.citation.line)
      )
        parts.push(f.citation.path + ":" + f.citation.line);
      if (typeof f.note === "string") parts.push(f.note);
      if (typeof f.evidence === "string") parts.push(f.evidence);
    }
    return clean(parts.join("\n\n"), 65536);
  } catch {
    // Older or shortened audit records still have the compact verdict.
    return;
  }
}

// The lease records a 500-character preview. The public answer lives beside
// private inputs and transcripts. Never scan the directory or follow a path
// supplied by a client, even when the original output has disappeared.
export async function workerReport(root: string, e: TimelineEvent) {
  if (
    e.kind !== "lease" ||
    e.label !== "run-completed" ||
    e.outcome !== "success" ||
    !e.workflowRunId ||
    !e.executionId ||
    (e.role !== "implementer" && e.role !== "revision") ||
    !e.detail
  )
    return;
  const files = e.artifacts?.filter((f) => outputName.test(path.basename(f)));
  if (files?.length !== 1) return;
  const file = files[0]!;
  const sessions = path.resolve(piAgentDir(), "sessions");
  // Pi's session-manager encodes the coordinator's cwd in the session folder.
  const folder =
    "--" +
    path
      .resolve(root)
      .replace(/^[/\\]/, "")
      .replace(/[/\\:]/g, "-") +
    "--";
  const relative = path.join(folder, "subagent-artifacts", path.basename(file));
  try {
    const expected = path.join(await fs.realpath(sessions), relative);
    if (file !== expected && file !== path.join(sessions, relative)) return;
    if ((await fs.realpath(file)) !== expected) return;
    const handle = await fs.open(
      expected,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        stat.nlink !== 1 ||
        stat.size < 1 ||
        stat.size > limit
      )
        return;
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size) return;
      const text = buffer.toString("utf8", 0, bytesRead);
      // A filename alone is insufficient to bind the report to this attempt.
      const preview = e.detail;
      if (
        text.trim() !== preview.trim() &&
        !(
          preview.length === 501 &&
          preview.endsWith("…") &&
          text.length > 500 &&
          text.startsWith(preview.slice(0, -1))
        )
      )
        return;
      return clean(text, limit);
    } finally {
      await handle.close();
    }
  } catch {
    // Pi may have pruned its artifacts. Keep the task and preview usable.
    return;
  }
}
