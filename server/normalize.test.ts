import { describe, expect, it } from "vitest";
import { columnForIssue } from "../shared/columns.ts";
import {
  isLeaseLive,
  normalizeIssue,
  type RawIssue,
  normalizeIssues,
  parseLease,
  withLiveness,
} from "./normalize.ts";

const NOW = Date.parse("2026-08-19T12:00:00Z");
const FUTURE = "2026-08-19T12:05:00Z";
const PAST = "2026-08-19T11:55:00Z";

function raw(overrides: RawIssue = {}): RawIssue {
  return {
    id: "proj-abc",
    title: "Do the thing",
    status: "open",
    priority: 2,
    issue_type: "task",
    created_at: "2026-08-19T10:00:00Z",
    updated_at: "2026-08-19T11:00:00Z",
    dependency_count: 0,
    dependent_count: 0,
    ...overrides,
  };
}

describe("normalizeIssue", () => {
  it("maps the store's column names onto the shared Issue shape", () => {
    const issue = normalizeIssue(
      raw({
        description: "why",
        acceptance_criteria: "tests pass",
        assignee: "someone@example.com",
        priority: 1,
        issue_type: "feature",
        dependency_count: 3,
        dependent_count: 2,
      }),
      NOW,
    );
    expect(issue).toMatchObject({
      id: "proj-abc",
      title: "Do the thing",
      description: "why",
      acceptance: "tests pass",
      assignee: "someone@example.com",
      priority: 1,
      issueType: "feature",
      dependencyCount: 3,
      dependentCount: 2,
    });
  });

  it("treats a missing metadata object as an empty one", () => {
    const issue = normalizeIssue(raw(), NOW);
    expect(issue.metadata).toEqual({});
    expect(issue.phase).toBeNull();
    expect(issue.lease).toBeNull();
    expect(issue.legacy).toBe(true);
  });

  describe("metadata coercion", () => {
    it("accepts a numeric lifecycle version (what pi-workgraph stores)", () => {
      const issue = normalizeIssue(
        raw({ metadata: { workgraph_lifecycle_version: 1 } }),
        NOW,
      );
      expect(issue.legacy).toBe(false);
    });

    it("accepts a string lifecycle version too", () => {
      const issue = normalizeIssue(
        raw({ metadata: { workgraph_lifecycle_version: "1" } }),
        NOW,
      );
      expect(issue.legacy).toBe(false);
    });

    it("counts an issue with no lifecycle key as legacy", () => {
      const issue = normalizeIssue(
        raw({ metadata: { workgraph_phase: "ready" } }),
        NOW,
      );
      expect(issue.legacy).toBe(true);
      expect(issue.phase).toBe("ready");
    });

    it("counts a null lifecycle value as legacy rather than crashing", () => {
      const issue = normalizeIssue(
        raw({ metadata: { workgraph_lifecycle_version: null } }),
        NOW,
      );
      expect(issue.legacy).toBe(true);
    });

    it("coerces a numeric priority string", () => {
      expect(normalizeIssue(raw({ priority: "3" }), NOW).priority).toBe(3);
    });
  });

  describe("phase and enum validation", () => {
    it("keeps a known phase", () => {
      const issue = normalizeIssue(
        raw({ metadata: { workgraph_phase: "reviewing" } }),
        NOW,
      );
      expect(issue.phase).toBe("reviewing");
    });

    it("maps an unknown phase to null", () => {
      const issue = normalizeIssue(
        raw({ metadata: { workgraph_phase: "teleporting" } }),
        NOW,
      );
      expect(issue.phase).toBeNull();
    });

    it("maps an unknown risk tier and workflow class to null", () => {
      const issue = normalizeIssue(
        raw({
          metadata: {
            workgraph_risk_tier: "catastrophic",
            workgraph_workflow_class: "vibes",
          },
        }),
        NOW,
      );
      expect(issue.riskTier).toBeNull();
      expect(issue.workflowClass).toBeNull();
    });

    it("falls back to open for an unrecognized status", () => {
      expect(normalizeIssue(raw({ status: "quantum" }), NOW).status).toBe(
        "open",
      );
    });
  });

  describe("lease parsing", () => {
    it("reports a lease with a future expiry as live", () => {
      const lease = parseLease(
        {
          lease_holder: "worker-1",
          lease_epoch: 4,
          lease_expires_at: FUTURE,
        },
        NOW,
      );
      expect(lease).toEqual({
        holder: "worker-1",
        epoch: 4,
        expiresAt: FUTURE,
        live: true,
      });
    });

    it("reports an expired lease as not live but keeps the holder", () => {
      const lease = parseLease(
        { lease_holder: "worker-1", lease_epoch: 4, lease_expires_at: PAST },
        NOW,
      );
      expect(lease?.live).toBe(false);
      expect(lease?.holder).toBe("worker-1");
    });

    it("accepts a string epoch", () => {
      const lease = parseLease(
        { lease_holder: "w", lease_epoch: "7", lease_expires_at: FUTURE },
        NOW,
      );
      expect(lease?.epoch).toBe(7);
    });

    it("treats a garbled epoch as 0", () => {
      const lease = parseLease(
        {
          lease_holder: "w",
          lease_epoch: "not-a-number",
          lease_expires_at: FUTURE,
        },
        NOW,
      );
      expect(lease?.epoch).toBe(0);
    });

    it("treats a missing epoch as 0", () => {
      const lease = parseLease(
        { lease_holder: "w", lease_expires_at: FUTURE },
        NOW,
      );
      expect(lease?.epoch).toBe(0);
    });

    it("treats a garbled expiry as not live", () => {
      const lease = parseLease(
        {
          lease_holder: "w",
          lease_epoch: 1,
          lease_expires_at: "yesterday-ish",
        },
        NOW,
      );
      expect(lease?.live).toBe(false);
    });

    it("returns no lease when the holder is missing, however much is left over", () => {
      expect(
        parseLease({ lease_epoch: 9, lease_expires_at: FUTURE }, NOW),
      ).toBeNull();
    });

    it("returns no lease for an empty holder string", () => {
      expect(
        parseLease({ lease_holder: "   ", lease_expires_at: FUTURE }, NOW),
      ).toBeNull();
    });
  });

  describe("withLiveness", () => {
    it("expires a lease that was live when it was fetched", () => {
      const issue = normalizeIssue(
        raw({ metadata: { lease_holder: "w", lease_expires_at: FUTURE } }),
        NOW,
      );
      expect(issue.lease?.live).toBe(true);
      const later = withLiveness(issue, Date.parse("2026-08-19T12:06:00Z"));
      expect(later.lease?.live).toBe(false);
    });

    it("leaves a lease-free issue untouched", () => {
      const issue = normalizeIssue(raw(), NOW);
      expect(withLiveness(issue, NOW)).toBe(issue);
    });
  });

  it("drops issues with no id rather than rendering blanks", () => {
    expect(normalizeIssues([raw(), { title: "orphan" }], NOW)).toHaveLength(1);
  });

  it("feeds columnForIssue correctly for a lifecycle issue", () => {
    const issue = normalizeIssue(
      raw({
        status: "in_progress",
        metadata: {
          workgraph_lifecycle_version: 1,
          workgraph_phase: "implementing",
        },
      }),
      NOW,
    );
    expect(columnForIssue(issue)).toBe("working");
  });

  // pi-workgraph first stored the review phase as `judging`. It reads that
  // name as `reviewing`, and so must this board, or the card would lose its
  // phase and fall out of its column.
  it("reads a phase stored under its former name as the current one", () => {
    const issue = normalizeIssue(
      raw({
        status: "in_progress",
        metadata: {
          workgraph_lifecycle_version: 1,
          workgraph_phase: "judging",
        },
      }),
      NOW,
    );
    expect(issue.phase).toBe("reviewing");
    expect(columnForIssue(issue)).toBe("reviewing");
  });
});

describe("isLeaseLive", () => {
  it("is false for an empty expiry", () => {
    expect(isLeaseLive("", NOW)).toBe(false);
  });

  it("is false exactly at the expiry instant", () => {
    expect(isLeaseLive(FUTURE, Date.parse(FUTURE))).toBe(false);
  });
});
