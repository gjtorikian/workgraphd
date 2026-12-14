/**
 * External-source markers on imported issues.
 *
 * Imported issues are plain rows (no workgraph lifecycle metadata — the
 * coordinator must ignore them until a human approves), so their provenance
 * rides in `pwui_*` metadata keys. The `pwui_` namespace is deliberately
 * distinct from the frozen `workgraph_*`/lease keys: nothing in pi-workgraph
 * reads these, and nothing here may ever collide with the interop contract.
 */
import type { ImportSource, Issue } from "./types.ts";

export const SOURCE_KEY = "pwui_source";
/** Stable dedup ref: "linear:ENG-123", "github:owner/repo#12",
 * "github-pr:owner/repo#7", "slack:C0123/p1712345678901234". */
export const SOURCE_REF_KEY = "pwui_source_ref";
export const SOURCE_URL_KEY = "pwui_source_url";
/** "1" on issues that belong in the review queue (GitHub PRs). */
export const REVIEW_QUEUE_KEY = "pwui_review_queue";

const SOURCES: readonly ImportSource[] = ["linear", "github", "slack"];

/** Metadata values keep the type they were written with, and this key has
 * been written as a string, a number, and a boolean over time — flatten. */
function metaText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return null;
}

export function issueSource(issue: Issue): ImportSource | null {
  const text = metaText(issue.metadata[SOURCE_KEY]);
  return text && (SOURCES as readonly string[]).includes(text)
    ? (text as ImportSource)
    : null;
}

export function issueSourceUrl(issue: Issue): string | null {
  const text = metaText(issue.metadata[SOURCE_URL_KEY]);
  return text && /^https?:\/\//i.test(text) ? text : null;
}

/** Review-queue items (imported PRs) live in Reviewing until they close. */
export function isReviewQueue(issue: Issue): boolean {
  const text = metaText(issue.metadata[REVIEW_QUEUE_KEY]);
  return text === "1" || text === "true";
}
