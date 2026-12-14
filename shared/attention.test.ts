import { describe, expect, it } from "vitest";
import { attentionFor, needsAttention, nextStep } from "./attention.ts";
import { columnForIssue } from "./columns.ts";
import type { Issue } from "./types.ts";

const now = Date.parse("2026-11-24T12:00:00Z");
const PR = "https://github.com/acme/site/pull/7";

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "wg-1",
    title: "t",
    status: "open",
    priority: 2,
    issueType: "task",
    assignee: null,
    description: null,
    acceptance: null,
    createdAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-24T00:00:00.000Z",
    closedAt: null,
    dependencyCount: 0,
    dependentCount: 0,
    phase: null,
    legacy: false,
    riskTier: null,
    workflowClass: null,
    lease: null,
    metadata: {},
    ...overrides,
  };
}

const reviewCard = (state?: string) =>
  issue({
    legacy: true,
    metadata: {
      pwui_review_queue: "1",
      pwui_source_url: PR,
      ...(state ? { pwui_review_state: state } : {}),
    },
  });

describe("attentionFor", () => {
  it("is null for work that is moving by itself", () => {
    for (const phase of ["ready", "planning", "implementing"] as const) {
      expect(attentionFor(issue({ phase }), now)).toBeNull();
    }
    expect(attentionFor(reviewCard("queued"), now)).toBeNull();
    expect(attentionFor(reviewCard("running"), now)).toBeNull();
  });

  it("says what a pull request card is waiting for", () => {
    expect(attentionFor(reviewCard("done"), now)).toBe("review-ready");
    expect(attentionFor(reviewCard("failed"), now)).toBe("review-failed");
    expect(attentionFor(reviewCard(), now)).toBe("unreviewed");
  });

  it("names a question, a parked plan, and an escalation", () => {
    expect(
      attentionFor(
        issue({
          phase: "implementing",
          metadata: {
            workgraph_decision_pending: true,
            workgraph_decision_id: "d1",
            workgraph_decision_question: "Break compatibility?",
          },
        }),
        now,
      ),
    ).toBe("decision");
    expect(attentionFor(issue({ phase: "plan_review" }), now)).toBe("plan");
    expect(attentionFor(issue({ phase: "escalated" }), now)).toBe("escalated");
  });

  it("tells a draft from work a person halted", () => {
    expect(attentionFor(issue({ phase: "draft" }), now)).toBe("draft");
    expect(
      attentionFor(
        issue({ phase: "implementing", metadata: { workgraph_halted: true } }),
        now,
      ),
    ).toBe("halted");
  });

  it("flags a worker whose reservation ran out", () => {
    const held = (expiresAt: string) =>
      issue({
        phase: "implementing",
        lease: { holder: "run/1", epoch: 1, expiresAt, live: false },
      });
    expect(attentionFor(held("2026-11-24T11:00:00Z"), now)).toBe("interrupted");
    expect(attentionFor(held("2026-11-24T13:00:00Z"), now)).toBeNull();
  });

  it("keeps finished work in view until its pull request merges", () => {
    const delivered = (state: "OPEN" | "MERGED") =>
      issue({
        phase: "accepted",
        status: "closed",
        metadata: { workgraph_followup_pr_url: PR },
        pullRequest: {
          url: PR,
          state,
          mergedAt: state === "MERGED" ? "2026-11-24T11:00:00.000Z" : null,
          checkedAt: "2026-11-24T11:30:00.000Z",
        },
      });
    expect(attentionFor(delivered("OPEN"), now)).toBe("delivered");
    expect(attentionFor(delivered("MERGED"), now)).toBeNull();
  });

  it("asks nothing of a stopped card whose pull request is merged", () => {
    const stopped = (
      overrides: Partial<Issue>,
      state: "OPEN" | "MERGED" = "MERGED",
    ) =>
      issue({
        ...overrides,
        metadata: { workgraph_followup_pr_url: PR, ...overrides.metadata },
        pullRequest: {
          url: PR,
          state,
          mergedAt: state === "MERGED" ? "2026-11-24T11:00:00.000Z" : null,
          checkedAt: "2026-11-24T11:30:00.000Z",
        },
      });
    const question = {
      workgraph_decision_pending: true,
      workgraph_decision_id: "d1",
      workgraph_decision_question: "Keep the comment?",
    };
    const waits = [
      stopped({ phase: "escalated", status: "blocked", metadata: question }),
      stopped({ phase: "escalated", status: "blocked" }),
      stopped({ phase: "implementing", metadata: { workgraph_halted: true } }),
      stopped({ phase: "plan_review" }),
    ];
    for (const card of waits) {
      expect(columnForIssue(card)).toBe("done");
      expect(attentionFor(card, now)).toBeNull();
      expect(nextStep(card, now)).toMatch(/^Merged\./);
    }

    // The same question on an open pull request still needs an answer.
    const open = stopped({ phase: "escalated", metadata: question }, "OPEN");
    expect(columnForIssue(open)).toBe("escalated");
    expect(attentionFor(open, now)).toBe("decision");
    expect(nextStep(open, now)).toBe("Keep the comment?");
  });

  it("leaves a merged card where it is while a run can work on it", () => {
    const card = (overrides: Partial<Issue>) =>
      issue({
        ...overrides,
        metadata: { workgraph_followup_pr_url: PR, ...overrides.metadata },
        pullRequest: {
          url: PR,
          state: "MERGED",
          mergedAt: "2026-11-24T11:00:00.000Z",
          checkedAt: "2026-11-24T11:30:00.000Z",
        },
      });
    expect(columnForIssue(card({ phase: "ready" }))).toBe("ready");
    expect(columnForIssue(card({ phase: "implementing" }))).toBe("working");
    expect(columnForIssue(card({ phase: "verifying" }))).toBe("reviewing");
    // A worker that did not confirm its halt can still be at work.
    const unconfirmed = card({
      phase: "implementing",
      metadata: { workgraph_halted: true, workgraph_halt_unconfirmed: true },
    });
    expect(columnForIssue(unconfirmed)).toBe("draft");
    expect(attentionFor(unconfirmed, now)).toBe("halted");
    expect(nextStep(unconfirmed, now)).toContain("Retry halt");
  });

  it("agrees with needsAttention, which is the same question as yes or no", () => {
    for (const card of [reviewCard(), reviewCard("running"), issue()]) {
      expect(needsAttention(card, now)).toBe(attentionFor(card, now) !== null);
    }
  });
});
