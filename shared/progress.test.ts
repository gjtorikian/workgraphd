import { describe, expect, it } from "vitest";
import type { RunActivityEntry } from "./types.ts";
import { latestIssueReport, readableTitle } from "./progress.ts";

const report = (
  at: string,
  overrides: Partial<RunActivityEntry> = {},
): RunActivityEntry => ({
  at,
  kind: "message",
  summary: "Tests passed",
  issueId: "task",
  workflowRunId: "current",
  role: "implementer",
  ...overrides,
});

describe("current work evidence", () => {
  it("does not present another task, previous attempt, or coordinator heartbeat as progress", () => {
    const wanted = report("2026-09-10T10:00:00Z");
    const entries = [
      wanted,
      report("2026-09-10T11:00:00Z", { workflowRunId: "old" }),
      report("2026-09-10T11:00:00Z", { issueId: "other" }),
      report("2026-09-10T11:00:00Z", { role: undefined }),
    ];
    expect(latestIssueReport(entries, "task", "current")).toBe(wanted);
    expect(latestIssueReport(entries, "task", undefined)).toBeUndefined();
  });
  it("uses report time even when packets arrive out of order and ignores invalid dates", () => {
    const newest = report("2026-09-10T11:00:00Z");
    expect(
      latestIssueReport(
        [newest, report("invalid"), report("2026-09-10T10:00:00Z")],
        "task",
        "current",
      ),
    ).toBe(newest);
  });
  it("preserves the actionable title and source reference without rewriting user titles", () => {
    expect(
      readableTitle("VULN-1240: f004 [HIGH] path_segment passes dot segments"),
    ).toEqual({
      reference: "VULN-1240: f004 [HIGH]",
      title: "path_segment passes dot segments",
    });
    expect(readableTitle("Review PR #131: dependency update").title).toBe(
      "Review PR #131: dependency update",
    );
  });
});
