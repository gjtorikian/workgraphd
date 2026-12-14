import { describe, expect, it } from "vitest";
import { columnForIssue } from "./columns.ts";
import {
  isReviewQueue,
  issueSource,
  issueSourceUrl,
  REVIEW_QUEUE_KEY,
  SOURCE_KEY,
  SOURCE_URL_KEY,
} from "./source.ts";
import type { Issue } from "./types.ts";

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "wg-1",
    title: "imported",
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

describe("issueSource", () => {
  it("reads a known source and rejects unknown values", () => {
    expect(issueSource(issue({ metadata: { [SOURCE_KEY]: "linear" } }))).toBe(
      "linear",
    );
    expect(issueSource(issue({ metadata: { [SOURCE_KEY]: "jira" } }))).toBe(
      null,
    );
    expect(issueSource(issue())).toBe(null);
  });
});

describe("issueSourceUrl", () => {
  it("returns only http(s) urls", () => {
    expect(
      issueSourceUrl(
        issue({ metadata: { [SOURCE_URL_KEY]: "https://linear.app/x" } }),
      ),
    ).toBe("https://linear.app/x");
    expect(
      issueSourceUrl(issue({ metadata: { [SOURCE_URL_KEY]: "not-a-url" } })),
    ).toBe(null);
  });
});

describe("isReviewQueue", () => {
  it("accepts the flag as a string, a number, or a boolean", () => {
    expect(
      isReviewQueue(issue({ metadata: { [REVIEW_QUEUE_KEY]: "1" } })),
    ).toBe(true);
    // Older records hold the flag as a number; values keep their written type.
    expect(isReviewQueue(issue({ metadata: { [REVIEW_QUEUE_KEY]: 1 } }))).toBe(
      true,
    );
    expect(
      isReviewQueue(issue({ metadata: { [REVIEW_QUEUE_KEY]: "0" } })),
    ).toBe(false);
    expect(isReviewQueue(issue())).toBe(false);
  });
});

describe("columnForIssue — review queue", () => {
  const pr = (overrides: Partial<Issue> = {}) =>
    issue({ metadata: { [REVIEW_QUEUE_KEY]: "1" }, ...overrides });

  it("pins open review-queue items to reviewing", () => {
    expect(columnForIssue(pr())).toBe("reviewing");
    expect(columnForIssue(pr({ status: "in_progress" }))).toBe("reviewing");
  });

  it("still lets closed win, and parks blocked in escalated", () => {
    expect(columnForIssue(pr({ status: "closed" }))).toBe("done");
    expect(columnForIssue(pr({ status: "blocked" }))).toBe("escalated");
  });

  it("does not disturb ordinary issues", () => {
    expect(columnForIssue(issue())).toBe("draft");
    expect(columnForIssue(issue({ legacy: false, phase: "reviewing" }))).toBe(
      "reviewing",
    );
  });
});
