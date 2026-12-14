import { describe, expect, it } from "vitest";
import type { Issue } from "../shared/types.ts";
import { awaitsMergeCheck, createMergeCheck } from "./mergeCheck.ts";

const now = Date.parse("2026-12-04T21:00:00Z");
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
    createdAt: "2026-12-04T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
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

const withPr = (overrides: Partial<Issue> = {}) =>
  issue({
    ...overrides,
    metadata: { workgraph_followup_pr_url: PR, ...overrides.metadata },
  });

const merged = {
  url: PR,
  state: "MERGED" as const,
  mergedAt: "2026-12-04T20:14:49Z",
  checkedAt: "2026-12-04T20:20:00Z",
};

function harness(initial: Issue[]) {
  let issues = initial;
  const checks: string[] = [];
  const rule = createMergeCheck({
    issuesFor: () => issues,
    check: async (projectId) => {
      checks.push(projectId);
    },
    now: () => now,
  });
  return {
    checks,
    rule,
    set(next: Issue[]) {
      issues = next;
    },
  };
}

describe("awaitsMergeCheck", () => {
  it("takes a stopped card whose pull request is not known as merged", () => {
    const keys = awaitsMergeCheck([withPr({ phase: "escalated" })], now);
    expect([...keys]).toEqual([`wg-1 ${PR}`]);
  });

  it("leaves a card that has no pull request, moves, or is merged", () => {
    expect(awaitsMergeCheck([issue({ phase: "escalated" })], now).size).toBe(0);
    expect(
      awaitsMergeCheck([withPr({ phase: "implementing" })], now).size,
    ).toBe(0);
    expect(
      awaitsMergeCheck(
        [withPr({ phase: "escalated", pullRequest: merged })],
        now,
      ).size,
    ).toBe(0);
  });
});

describe("createMergeCheck", () => {
  it("asks one time when a card comes to need a person", () => {
    const h = harness([withPr({ phase: "implementing" })]);
    h.rule.evaluate("p");
    expect(h.checks).toEqual([]);

    h.set([withPr({ phase: "escalated" })]);
    h.rule.evaluate("p");
    h.rule.evaluate("p");
    expect(h.checks).toEqual(["p"]);
  });

  it("asks one time for a repo with more than one new card", () => {
    const h = harness([
      withPr({ phase: "escalated" }),
      withPr({ id: "wg-2", phase: "escalated" }),
    ]);
    h.rule.evaluate("p");
    expect(h.checks).toEqual(["p"]);
  });

  it("asks again when a card moves on and stops again", () => {
    const h = harness([withPr({ phase: "escalated" })]);
    h.rule.evaluate("p");
    h.set([withPr({ phase: "implementing" })]);
    h.rule.evaluate("p");
    h.set([withPr({ phase: "escalated" })]);
    h.rule.evaluate("p");
    expect(h.checks).toEqual(["p", "p"]);
  });

  it("asks for finished work whose pull request is possibly merged", () => {
    const h = harness([withPr({ status: "closed", phase: "accepted" })]);
    h.rule.evaluate("p");
    expect(h.checks).toEqual(["p"]);
  });

  it("does not ask again after the answer is merged", () => {
    const h = harness([withPr({ phase: "escalated" })]);
    h.rule.evaluate("p");
    h.set([withPr({ phase: "escalated", pullRequest: merged })]);
    h.rule.evaluate("p");
    expect(h.checks).toEqual(["p"]);
  });
});
