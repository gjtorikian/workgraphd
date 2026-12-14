import type { Issue, Lease } from "../types.ts";

/** Test-only issue builder. Defaults describe a plain legacy row. */
export function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "wg-1",
    title: "Coordinator drops the lease when a write times out",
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

export function makeLease(overrides: Partial<Lease> = {}): Lease {
  return {
    holder: "coordinator/4242",
    epoch: 3,
    expiresAt: "2026-08-19T12:05:00.000Z",
    live: true,
    ...overrides,
  };
}
