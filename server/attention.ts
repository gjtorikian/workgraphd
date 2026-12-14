/**
 * GET /api/attention: every card that needs a person, across the watched
 * repos, in one list.
 *
 * It is the answer to "does the board need me?", for something that asks on
 * its own schedule instead of keeping the board open. The rules are the
 * board's own (shared/attention.ts), so the list and the board's "Needs
 * attention" filter cannot disagree. Nothing is sent anywhere: this server
 * does not know who reads the list, or whether anyone does.
 */
import {
  attentionFor,
  nextStep,
  type AttentionItem,
} from "../shared/attention.ts";
import { pendingDecision } from "../shared/decision.ts";
import { issuePullRequest } from "../shared/pullRequest.ts";
import type { Issue } from "../shared/types.ts";
import type { RegistryEntry } from "./registry.ts";
import { latestReviewNote } from "./reviewNotes.ts";

/** Enough of a review to decide what to do about it; the card has the rest. */
export const MAX_DETAIL_CHARS = 4_000;

function bounded(text: string): string {
  return text.length > MAX_DETAIL_CHARS
    ? `${text.slice(0, MAX_DETAIL_CHARS).trimEnd()}\n[cut short; the card has all of it]`
    : text;
}

function detailFor(
  entry: RegistryEntry,
  issue: Issue,
  kind: AttentionItem["kind"],
): string | null {
  if (kind === "decision") return pendingDecision(issue)?.question ?? null;
  if (kind !== "review-ready" && kind !== "review-failed") return null;
  let note: ReturnType<typeof latestReviewNote>;
  try {
    note = latestReviewNote(entry.path, issue.id);
  } catch {
    return null;
  }
  if (!note) return null;
  return bounded(note.kind === "result" ? note.findings : note.reason);
}

export function attentionItems(
  entries: readonly RegistryEntry[],
  issuesFor: (projectId: string) => readonly Issue[],
  now: number,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const entry of entries) {
    for (const issue of issuesFor(entry.id)) {
      const kind = attentionFor(issue, now);
      if (!kind) continue;
      items.push({
        projectId: entry.id,
        project: entry.name,
        id: issue.id,
        title: issue.title,
        kind,
        next: nextStep(issue, now),
        detail: detailFor(entry, issue, kind),
        pullRequest: issuePullRequest(issue)?.url ?? null,
        path: `#/issue/${encodeURIComponent(entry.id)}/${encodeURIComponent(issue.id)}`,
      });
    }
  }
  return items;
}
