import { describe, expect, it } from "vitest";
import {
  REVIEW_STATE_KEY,
  reviewInFlight,
  reviewState,
  reviewStateOf,
} from "./review.ts";
import type { Issue } from "./types.ts";

const card = (state: unknown) =>
  ({ metadata: { [REVIEW_STATE_KEY]: state } }) as unknown as Issue;

describe("reviewState", () => {
  it("reads the four states", () => {
    for (const state of ["queued", "running", "done", "failed"]) {
      expect(reviewState(card(state))).toBe(state);
    }
  });

  it("is null for a card nobody asked to review, or a value it does not know", () => {
    expect(reviewStateOf({})).toBeNull();
    expect(reviewState(card("paused"))).toBeNull();
    expect(reviewState(card(1))).toBeNull();
  });
});

describe("reviewInFlight", () => {
  it("is true only while a review is queued or running", () => {
    expect(reviewInFlight(card("queued"))).toBe(true);
    expect(reviewInFlight(card("running"))).toBe(true);
    expect(reviewInFlight(card("done"))).toBe(false);
    expect(reviewInFlight(card("failed"))).toBe(false);
    expect(reviewInFlight(card(undefined))).toBe(false);
  });
});
