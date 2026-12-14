import { describe, expect, it, vi } from "vitest";
import type { PrReviewStep } from "../shared/steps.ts";
import type { Issue } from "../shared/types.ts";
import { createAutoReview, wantsReview } from "./autoReview.ts";
import type { RegistryEntry } from "./registry.ts";
import type { ReviewJob } from "./reviewer.ts";

const PR = "https://github.com/acme/widgets/pull/7";

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "wg-1",
    title: "Review PR #7: add widgets",
    status: "open",
    priority: 2,
    issueType: "task",
    assignee: null,
    description: null,
    acceptance: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    closedAt: null,
    dependencyCount: 0,
    dependentCount: 0,
    phase: null,
    legacy: true,
    riskTier: null,
    workflowClass: null,
    lease: null,
    metadata: {},
    ...overrides,
  };
}

/** A pull request review card, as an import makes one. */
function card(
  metadata: Record<string, unknown> = {},
  overrides: Partial<Issue> = {},
): Issue {
  return issue({
    metadata: { pwui_review_queue: "1", pwui_source_url: PR, ...metadata },
    ...overrides,
  });
}

describe("wantsReview", () => {
  it("is true for a review card nobody has reviewed", () => {
    expect(wantsReview(card())).toBe(true);
  });

  it.each(["queued", "running", "done", "failed"])(
    "is false once a review is %s",
    (state) => {
      expect(wantsReview(card({ pwui_review_state: state }))).toBe(false);
    },
  );

  it("is false for work that is not a review card", () => {
    expect(wantsReview(issue({ phase: "reviewing", legacy: false }))).toBe(
      false,
    );
    expect(wantsReview(issue({ metadata: { pwui_source_url: PR } }))).toBe(
      false,
    );
  });

  // Each of these has left Reviewing, or has nothing left to review.
  it("is false for a card that is closed, blocked, merged, or sent a follow-up", () => {
    expect(wantsReview(card({}, { status: "closed" }))).toBe(false);
    expect(wantsReview(card({}, { status: "blocked" }))).toBe(false);
    expect(
      wantsReview(card({ workgraph_followup_at: "2026-08-02T00:00:00Z" })),
    ).toBe(false);
    const observed = (state: "OPEN" | "CLOSED" | "MERGED") =>
      card(
        {},
        {
          pullRequest: {
            url: PR,
            state,
            mergedAt: state === "MERGED" ? "2026-08-02T00:00:00.000Z" : null,
            checkedAt: "2026-08-02T00:00:00.000Z",
          },
        },
      );
    expect(wantsReview(observed("MERGED"))).toBe(false);
    expect(wantsReview(observed("CLOSED"))).toBe(false);
    expect(wantsReview(observed("OPEN"))).toBe(true);
  });

  it("is false for a review card with no pull request link", () => {
    expect(wantsReview(issue({ metadata: { pwui_review_queue: "1" } }))).toBe(
      false,
    );
  });
});

function harness(step: Partial<PrReviewStep> = {}) {
  const entry: RegistryEntry = { id: "p1", name: "widgets", path: "/w" };
  const state = {
    issues: [] as Issue[],
    step: { skills: ["review"], extra: "", auto: true, ...step },
  };
  const request = vi.fn<(job: ReviewJob) => void>();
  const auto = createAutoReview({
    registry: {
      list: () => [entry],
      get: (id) => (id === entry.id ? entry : null),
    },
    issuesFor: (id) => (id === entry.id ? state.issues : []),
    step: () => state.step,
    request,
  });
  return { auto, entry, request, state };
}

describe("createAutoReview", () => {
  it("asks for a review of each card that has never had one", () => {
    const h = harness({ extra: "Be brief." });
    h.state.issues = [
      card({}, { id: "wg-1" }),
      card({ pwui_review_state: "done" }, { id: "wg-2" }),
      issue({ id: "wg-3", phase: "ready", legacy: false }),
    ];
    h.auto.evaluate("p1");
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.request).toHaveBeenCalledWith({
      project: h.entry,
      issueId: "wg-1",
      prUrl: PR,
      step: { skills: ["review"], extra: "Be brief." },
    });
  });

  // The store re-reads a repo every time one of its cards changes, and a
  // queued review changes its card. One ask per card has to survive that.
  it("asks once, however often the repo is read again", () => {
    const h = harness();
    h.state.issues = [card()];
    h.auto.evaluate("p1");
    h.auto.evaluate("p1");
    h.auto.evaluateAll();
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it("does not ask again from inside the request it is making", () => {
    const h = harness();
    h.state.issues = [card()];
    h.request.mockImplementation(() => h.auto.evaluate("p1"));
    h.auto.evaluate("p1");
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it("does nothing while automatic review is off, and catches up when it is on", () => {
    const h = harness({ auto: false });
    h.state.issues = [card()];
    h.auto.evaluate("p1");
    expect(h.request).not.toHaveBeenCalled();
    h.state.step = { ...h.state.step, auto: true };
    h.auto.evaluateAll();
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  // A review that cannot be queued (pi missing, say) must not be retried on
  // every read of the repo, and must not stop the cards after it.
  it("moves on from a card whose review could not be queued", () => {
    const h = harness();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    h.state.issues = [card({}, { id: "wg-1" }), card({}, { id: "wg-2" })];
    h.request.mockImplementationOnce(() => {
      throw new Error("pi is not on the server's PATH");
    });
    h.auto.evaluate("p1");
    h.auto.evaluate("p1");
    expect(h.request.mock.calls.map(([job]) => job.issueId)).toEqual([
      "wg-1",
      "wg-2",
    ]);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("ignores a repo that is no longer watched", () => {
    const h = harness();
    h.state.issues = [card()];
    h.auto.evaluate("gone");
    expect(h.request).not.toHaveBeenCalled();
  });
});
