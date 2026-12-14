import { describe, expect, it } from "vitest";
import { REVIEW_STATE_KEY } from "../review.ts";
import { REVIEW_QUEUE_KEY } from "../source.ts";
import type { WorkgraphPhase } from "../types.ts";
import { makeIssue, makeLease } from "./fixtures.ts";
import { cardProgress, isInterrupted } from "./progress.ts";

const NOW = Date.parse("2026-08-19T12:00:00Z");
const issue = makeIssue({
  phase: "implementing",
  status: "in_progress",
  legacy: false,
  lease: makeLease(),
});

describe("interrupted work", () => {
  it("switches at expiry without needing the server's cached live flag to change", () => {
    const expiry = Date.parse(issue.lease!.expiresAt);
    expect(cardProgress(issue, expiry - 1)?.label).toBe("Implementing");
    expect(cardProgress(issue, expiry)?.label).toBe("Interrupted");
    const renewed = {
      ...issue,
      lease: makeLease({ expiresAt: "2026-08-19T12:10:00Z" }),
    };
    expect(cardProgress(renewed, expiry)?.label).toBe("Implementing");
  });

  it.each<WorkgraphPhase>([
    "planning",
    "implementing",
    "revising",
    "reviewing",
    "verifying",
  ])("recognizes an expired claim during %s", (phase) => {
    expect(isInterrupted({ ...issue, phase }, NOW + 300_000)).toBe(true);
  });

  it("does not infer interruption from missing or malformed lease data", () => {
    expect(isInterrupted({ ...issue, lease: null }, NOW)).toBe(false);
    expect(
      isInterrupted(
        { ...issue, lease: makeLease({ holder: "" }) },
        NOW + 300_000,
      ),
    ).toBe(false);
    expect(
      isInterrupted(
        { ...issue, lease: makeLease({ expiresAt: "unknown", live: false }) },
        NOW,
      ),
    ).toBe(false);
  });

  it("ignores completed, inactive, legacy, and imported review work with old claims", () => {
    const expired = NOW + 300_000;
    for (const phase of ["draft", "ready", "accepted", "escalated"] as const) {
      expect(isInterrupted({ ...issue, phase }, expired)).toBe(false);
      expect(cardProgress({ ...issue, phase }, expired)).toBeNull();
    }
    expect(isInterrupted({ ...issue, status: "closed" }, expired)).toBe(false);
    expect(isInterrupted({ ...issue, legacy: true }, expired)).toBe(false);
    expect(
      isInterrupted(
        { ...issue, metadata: { [REVIEW_QUEUE_KEY]: "1" } },
        expired,
      ),
    ).toBe(false);
    expect(cardProgress({ ...issue, status: "closed" }, expired)).toBeNull();
  });
});

describe("a pull request review card's own review", () => {
  const card = (state?: string, extra: Record<string, unknown> = {}) =>
    makeIssue({
      status: "open",
      metadata: {
        [REVIEW_QUEUE_KEY]: "1",
        ...(state ? { [REVIEW_STATE_KEY]: state } : {}),
        ...extra,
      },
    });

  it("shows nothing until a review is asked for", () => {
    expect(cardProgress(card(), NOW)).toBeNull();
  });

  it.each([
    ["queued", "Review queued"],
    ["running", "Reviewing"],
    ["done", "Review ready"],
    ["failed", "Review did not finish"],
  ])("labels a %s review", (state, label) => {
    expect(cardProgress(card(state), NOW)).toMatchObject({
      label,
      interrupted: false,
    });
  });

  // A follow-up turns the card into ordinary work; its old review is history.
  it("stops showing once the card was sent a follow-up", () => {
    expect(
      cardProgress(
        card("done", { workgraph_followup_at: "2026-08-19T11:00:00Z" }),
        NOW,
      ),
    ).toBeNull();
  });

  it("stops showing once the card is closed", () => {
    expect(cardProgress({ ...card("done"), status: "closed" }, NOW)).toBeNull();
  });

  it("never applies to a card that is not a review card", () => {
    expect(
      cardProgress(
        makeIssue({ metadata: { [REVIEW_STATE_KEY]: "running" } }),
        NOW,
      ),
    ).toBeNull();
  });
});
