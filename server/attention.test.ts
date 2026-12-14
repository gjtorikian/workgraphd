import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REVIEW_PREFIX } from "../shared/review.ts";
import { attentionItems, MAX_DETAIL_CHARS } from "./attention.ts";
import { normalizeIssue } from "./normalize.ts";
import type { RegistryEntry } from "./registry.ts";
import { latestReviewNote } from "./reviewNotes.ts";
import { addComment, listIssues } from "./store.ts";
import { scratch, seed, type Scratch } from "./testStore.ts";

const PR = "https://github.com/acme/site/pull/7";
const now = Date.parse("2026-11-24T12:00:00Z");

let tmp: Scratch;
let entry: RegistryEntry;

beforeEach(() => {
  tmp = scratch();
  entry = { id: "proj-1", name: "site", path: tmp.repo("site") };
});

afterEach(() => {
  tmp.cleanup();
});

const issues = () =>
  (listIssues(entry.path) ?? []).map((row) => normalizeIssue(row, now));

function reviewCard(state?: string): string {
  return seed(entry.path, {
    title: "Review PR #7: fix login",
    metadata: {
      pwui_source_url: PR,
      pwui_review_queue: "1",
      ...(state ? { pwui_review_state: state } : {}),
    },
  });
}

describe("latestReviewNote", () => {
  it("reads the findings a review saved, and prefers the newest review", () => {
    const id = reviewCard("done");
    expect(latestReviewNote(entry.path, id)).toBeNull();
    addComment(
      entry.path,
      id,
      `${REVIEW_PREFIX} result ${JSON.stringify({ findings: "First pass." })}`,
    );
    addComment(entry.path, id, "an ordinary comment");
    addComment(
      entry.path,
      id,
      `${REVIEW_PREFIX} failed ${JSON.stringify({ reason: "Timed out." })}`,
    );
    expect(latestReviewNote(entry.path, id)).toEqual({
      kind: "failed",
      reason: "Timed out.",
    });
  });

  it("ignores a comment that only looks like an outcome", () => {
    const id = reviewCard("done");
    addComment(entry.path, id, `${REVIEW_PREFIX} result not json`);
    addComment(entry.path, id, `${REVIEW_PREFIX} result {"findings":7}`);
    expect(latestReviewNote(entry.path, id)).toBeNull();
  });
});

describe("attentionItems", () => {
  it("lists a reviewed card with its findings and where to open it", () => {
    const id = reviewCard("done");
    addComment(
      entry.path,
      id,
      `${REVIEW_PREFIX} result ${JSON.stringify({ findings: "[MEDIUM] Pagination skips a page." })}`,
    );
    reviewCard("running");
    seed(entry.path, {
      title: "Moving by itself",
      metadata: { workgraph_phase: "implementing" },
    });

    expect(attentionItems([entry], issues, now)).toEqual([
      {
        projectId: "proj-1",
        project: "site",
        id,
        title: "Review PR #7: fix login",
        kind: "review-ready",
        next: "Read the review in Activity, then merge or follow up.",
        detail: "[MEDIUM] Pagination skips a page.",
        pullRequest: PR,
        path: `#/issue/proj-1/${id}`,
      },
    ]);
  });

  it("gives the question a run asked", () => {
    seed(entry.path, {
      title: "Needs an answer",
      metadata: {
        workgraph_phase: "implementing",
        workgraph_decision_pending: true,
        workgraph_decision_id: "d1",
        workgraph_decision_question: "Break compatibility?",
      },
    });
    const [item] = attentionItems([entry], issues, now);
    expect(item).toMatchObject({
      kind: "decision",
      detail: "Break compatibility?",
      pullRequest: null,
    });
  });

  it("cuts a long review short and says the card has the rest", () => {
    const id = reviewCard("done");
    addComment(
      entry.path,
      id,
      `${REVIEW_PREFIX} result ${JSON.stringify({ findings: "x".repeat(MAX_DETAIL_CHARS + 50) })}`,
    );
    const [item] = attentionItems([entry], issues, now);
    expect(item!.detail!.startsWith("x".repeat(MAX_DETAIL_CHARS))).toBe(true);
    expect(item!.detail).toMatch(/the card has all of it\]$/);
  });

  it("is empty when nothing needs a person", () => {
    reviewCard("queued");
    expect(attentionItems([entry], issues, now)).toEqual([]);
    expect(attentionItems([], issues, now)).toEqual([]);
  });
});
