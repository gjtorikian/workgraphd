import { describe, it, expect } from "vitest";
import { Journal } from "./journal.ts";
import { Observer, recordMessageUsage } from "./observer.ts";
import { audit, quality, spend } from "./quality.ts";
import { transitions } from "./brief.ts";
import { linkedPull, pullSummary } from "./pulls.ts";
import { normalizeIssue } from "../normalize.ts";
import { checkSummary } from "../github.ts";
import { validator } from "./commands.ts";
import type { View } from "./view.ts";

const url = "https://github.com/a/b/pull/1",
  head = "a".repeat(40);
const key = {
  projectId: "tasks",
  issueId: "t",
  runId: "run",
  executionId: "exec",
  role: "implementer",
};
const issue = normalizeIssue({
  id: "t",
  title: "Example",
  status: "closed",
  metadata: {
    workgraph_workflow_class: "reviewed",
    workgraph_lifecycle_version: 1,
    pwui_triage: "low",
    pwui_triage_low: 0.65,
  },
});
function comments(rows: [string, object][]) {
  return rows.map(([label, fields], i) => ({
    id: String(i),
    issue_id: "t",
    created_at: "2026-12-14T00:00:00Z",
    text: label + " " + JSON.stringify({ workflowRunId: "run", ...fields }),
  }));
}
const history = comments([
  [
    "workgraph-lease run-completed",
    {
      role: "implementer",
      executionId: "exec",
      provenance: { model: "model-A" },
    },
  ],
  [
    "workgraph-verdict verdict",
    {
      executionId: "r1",
      summary: "reject blocking=1",
      reviewerProvenance: { model: "model-B" },
      attempt: 1,
    },
  ],
  ["workgraph-verdict recheck", { executionId: "r1", summary: "pass" }],
  ["workgraph-lease run-completed", { role: "revision", executionId: "rev" }],
  ["workgraph-lease run-completed", { role: "revision", executionId: "rev" }],
  ["workgraph-proof receipt", { passed: false, attempt: 1 }],
  ["workgraph-proof base-receipt", { passed: false, attempt: 1 }],
  ["workgraph-lease decision-needed", { decisionId: "d1" }],
  [
    "workgraph-lease decision-provided",
    { decisionId: "d1", workflowRunId: undefined },
  ],
  [
    "workgraph-verdict verdict",
    { executionId: "r2", summary: "pass blocking=0", attempt: 2 },
  ],
  ["workgraph-proof stamp", {}],
  ["workgraph-outcome outcome", { outcome: "needed_fixes" }],
  [
    "workgraph-lease run-completed",
    { workflowRunId: "run2", role: "planner", executionId: "plan2" },
  ],
  [
    "workgraph-lease run-completed",
    {
      workflowRunId: "run2",
      role: "implementer",
      executionId: "exec2",
      provenance: { model: "model-A" },
    },
  ],
  [
    "workgraph-verdict verdict",
    {
      workflowRunId: "run2",
      executionId: "review2",
      summary: "pass blocking=0",
      reviewerProvenance: { model: "model-B" },
      attempt: 1,
    },
  ],
  ["pwui-review result", { findings: "private" }],
  ["pwui-review failed", { reason: "private" }],
]);
describe("reports", () => {
  it("keeps workflow denominators, counted interventions, shortcut evidence and real model pairs separate", () => {
    const journal = new Journal(":memory:", () => {});
    const target = { projectId: "tasks", issueId: "t" };
    const v = {
      journal,
      hostId: "test",
      tasks: {
        auditSource: () => ({ issue, comments: history }),
        patchReviews: () => ({ completed: 2, failed: 0 }),
      },
      snapshot: () => ({
        projects: [],
        issues: [{ target, pullRequest: { state: "MERGED", url } }],
      }),
    } as unknown as View;
    const q = quality(v);
    expect(validator("Stats")(q)).toBe(true);
    expect(q.totals).toMatchObject({
      workflows: 2,
      reviewed: 2,
      firstPass: 1,
      revisions: 1,
      planned: 1,
      verificationFailures: 1,
      asked: 1,
      intervened: 1,
      neededFixes: 1,
    });
    expect(q.shortcuts).toMatchObject({ evaluated: 1, flagged: 1, pending: 0 });
    expect(q.pairs).toEqual([
      {
        implementer: "model-A",
        reviewer: "model-B",
        firstPass: 1,
        reviewed: 2,
        revisions: 1,
      },
    ]);
    expect(q.reviews).toEqual({ completed: 3, failed: 1 });
    expect(q.merges).toMatchObject({ changes: 1, priced: 0, meanUsd: null });
    expect(JSON.stringify(q)).not.toContain("private");
    journal.usage(key, { tokens: 7, usd: 0.04 });
    expect(quality(v).merges).toMatchObject({
      priced: 1,
      partial: 1,
      meanUsd: 0.04,
    });
    journal.close();
  });
  it("does not call an unknown or later verdict a first pass or infer System One from a missing plan", () => {
    const result = audit(
      { ...issue, metadata: {} },
      comments([
        ["workgraph-verdict verdict", { attempt: 2, summary: "pass" }],
        [
          "workgraph-verdict verdict",
          { workflowRunId: "y", attempt: 1, summary: "unreadable" },
        ],
        [
          "workgraph-verdict verdict",
          { workflowRunId: "y", attempt: 2, summary: "pass" },
        ],
      ]),
    );
    expect(result.runs.map((s) => [s.first, s.shortcut])).toEqual([
      [undefined, false],
      [undefined, false],
    ]);
  });
  it("uses metered provider totals once, excludes payloads and leaves unpriced usage unknown", () => {
    const journal = new Journal(":memory:", () => {});
    const observer = new Observer(journal);
    const msg = {
      role: "assistant",
      timestamp: 12,
      model: "p/m",
      content: "private text",
      usage: { input: 1, output: 4, cost: { total: 0 } },
    };
    recordMessageUsage(journal, key, msg);
    recordMessageUsage(journal, key, msg);
    expect(spend(journal)).toMatchObject({
      priced: 0,
      unpriced: 1,
      tokens: 5,
      usd: null,
    });
    const total = {
      ...key,
      workflowRunId: key.runId,
      usage: { tokens: 8, usd: 0.17, model: "p/m", secret: "private text" },
    };
    observer.child(key.projectId, total);
    observer.child(key.projectId, total);
    recordMessageUsage(journal, key, msg);
    const s = spend(journal);
    expect(s).toMatchObject({ priced: 1, unpriced: 0, tokens: 8, usd: 0.17 });
    expect(spend(journal, s.through).usd).toBeNull();
    expect(
      JSON.stringify(journal.db.prepare("SELECT * FROM model_usage").all()),
    ).not.toContain("private text");
    journal.close();
  });
  it("reports an unseen merge and GitHub feedback without replaying old archives", () => {
    const finished: any = {
      state: "done",
      github: "MERGED",
      linked: "url",
      verificationFailures: 0,
    };
    expect(transitions(undefined, finished, "")).toEqual([]);
    const open = {
      ...finished,
      github: "OPEN",
      comments: 1,
      head: "a",
      checks: "pending",
      attention: "delivered",
      occurrence: "a",
    };
    expect(transitions(open, open, "")).toEqual([]);
    expect(transitions(open, finished, "").map((c) => c.kind)).toEqual([
      "merged",
    ]);
    const next = {
      ...open,
      comments: 2,
      head: "b",
      checks: "failing",
      verificationFailures: 1,
    };
    expect(transitions(open, next, "Failing").map((c) => c.kind)).toEqual([
      "verification-failed",
      "new-head",
      "discussion",
      "github",
    ]);
  });
  it("distinguishes current GitHub head from the reviewed one and refuses to call unknown checks passing", () => {
    expect(checkSummary([])).toMatchObject({ checks: "none" });
    expect(
      checkSummary([{ __typename: "CheckRun", status: "IN_PROGRESS" }]),
    ).toMatchObject({ checks: "pending" });
    expect(
      checkSummary([{ __typename: "StatusContext", state: "SUCCESS" }, {}]),
    ).toMatchObject({ checks: "unknown" });
    expect(
      checkSummary([
        { __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" },
      ]),
    ).toMatchObject({ checks: "unknown" });
    expect(
      checkSummary([
        { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" },
        { __typename: "StatusContext", state: "PENDING" },
      ]),
    ).toMatchObject({ checks: "failing", checksFailed: 1 });
    const pr = linkedPull(url, head, {
      url,
      state: "OPEN",
      checkedAt: new Date().toISOString(),
      mergedAt: null,
      githubHead: "b".repeat(40),
      reviewDecision: "CHANGES_REQUESTED",
      mergeState: "DIRTY",
    });
    expect(pr.changed).toBe(true);
    expect(pr.headSha).toBe(head);
    expect(pullSummary(pr)).toMatch(
      /new commits.*conflicts.*changes requested/,
    );
    for (const [checksFailed, text] of [
      [1, "1 failing check"],
      [2, "2 failing checks"],
    ] as const) {
      expect(
        pullSummary({ ...pr, checks: "failing", checksFailed })
          ?.split(" · ")
          .at(-1),
      ).toBe(text);
    }
  });
});
