import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  followUpIssue,
  GITHUB_ACTIONS_RULE,
  haltIssue,
  withIssueControl,
} from "./issueControl.ts";
import { listComments, showIssue, addComment } from "./store.ts";
import {
  recordSequence,
  recordWrites,
  scratch,
  seed,
  stored,
  writeElsewhere,
  type Scratch,
  type Seed,
} from "./testStore.ts";
import { approve, deleteIssue } from "./workgraph.ts";
import { parseTimelineComment } from "./timeline.ts";
import { columnForIssue } from "../shared/columns.ts";

let tmp: Scratch;
beforeEach(() => {
  tmp = scratch();
});
afterEach(() => {
  tmp.cleanup();
});

/** One issue mid-review, held by a live worker — unless told otherwise. */
function fixture(
  extra: Pick<Seed, "status" | "assignee"> = {},
  metadata: Record<string, string | number | boolean> = {},
) {
  const dir = tmp.repo();
  const id = seed(dir, {
    title: "Fix existing PR",
    description: "Original problem",
    priority: 1,
    status: extra.status ?? "in_progress",
    assignee: "assignee" in extra ? extra.assignee : "worker",
    metadata: {
      workgraph_lifecycle_version: 1,
      workgraph_phase: "reviewing",
      workgraph_workflow_class: "reviewed",
      workgraph_workflow_run_id: "run/original",
      lease_epoch: 3,
      lease_holder: "run/original",
      lease_expires_at: new Date(Date.now() + 300_000).toISOString(),
      ...metadata,
    },
  });
  return {
    dir,
    id,
    /** The row as stored right now. */
    row: () => stored(dir, id),
    comments: () => listComments(dir, id).map((comment) => comment.text),
    writes: recordWrites(dir),
    sequence: recordSequence(dir),
  };
}

const stopped = async () => ({ warning: null });
const wroteReady = (f: ReturnType<typeof fixture>) =>
  f.writes().some((write) => write.metadata.workgraph_phase === "ready");

describe("human issue controls", () => {
  it("records a decision before resuming the original task in its retained workspace", async () => {
    const f = fixture(
      {},
      {
        workgraph_decision_pending: true,
        workgraph_decision_id: "decision/1",
        workgraph_decision_question: "Allow the compatibility break?",
      },
    );
    const result = await followUpIssue(
      f.dir,
      f.id,
      "Preserve compatibility and document migration.",
      stopped,
      "decision/1",
    );
    expect(result.issue.phase).toBe("ready");
    expect(result.issue.metadata.workgraph_decision_pending).toBe(false);
    expect(result.issue.metadata.workgraph_workspace_run_id).toBe(
      "run/original",
    );
    expect(result.issue.description).toContain(
      "Allow the compatibility break?",
    );
    expect(result.issue.description).toContain(
      "Preserve compatibility and document migration.",
    );
    expect(result.issue.description).toContain("Original problem");
    const comment = f
      .comments()
      .find((c) => c.startsWith("workgraph-lease decision-provided "))!;
    expect(
      parseTimelineComment({
        id: "c1",
        text: comment,
        author: "user",
        created_at: "2026-09-10T10:00:00Z",
      })?.detail,
    ).toContain("Preserve compatibility");
    // The reply is on record BEFORE the write that lets a worker pick the
    // issue up — a worker must never start without the answer it waited for.
    const order = f.sequence();
    expect(
      order.indexOf("comment:workgraph-lease decision-provided"),
    ).toBeGreaterThan(-1);
    expect(
      order.indexOf("comment:workgraph-lease decision-provided"),
    ).toBeLessThan(order.indexOf("issue:ready"));
  });

  it("accepts only the named diff guard on an explicit answer and keeps prior allowances", async () => {
    const f = fixture(
      {},
      {
        workgraph_decision_pending: true,
        workgraph_decision_id: "guard-run-2",
        workgraph_decision_gate: "unproven-tests",
        workgraph_guard_allowed: "scope",
      },
    );
    await followUpIssue(f.dir, f.id, " Allow ", stopped, "guard-run-2");
    expect(f.row().metadata).toMatchObject({
      workgraph_guard_allowed: "scope,unproven-tests",
      workgraph_guard_allowed_by: expect.any(String),
      workgraph_decision_pending: false,
      workgraph_decision_gate: "",
      workgraph_phase: "ready",
    });
    const audit = f
      .comments()
      .find((c) => c.startsWith("workgraph-lease decision-provided "))!;
    expect(JSON.parse(audit.slice(audit.indexOf("{")))).toMatchObject({
      decisionId: "guard-run-2",
      gates: ["unproven-tests"],
      allowed: true,
    });
  });

  it.each([
    ["guard-run-2", "unproven-tests", "allow."],
    ["guard-run-2", "unproven-tests", "allow something else"],
    ["guard-run-2", "review,check", "allow"],
    ["guard-run-2", "", "allow"],
    ["executor-1", "scope", "allow"],
  ])(
    "keeps other replies as instructions (%s, %s, %s)",
    async (id, gate, input) => {
      const f = fixture(
        {},
        {
          workgraph_decision_pending: true,
          workgraph_decision_id: id,
          workgraph_decision_question:
            'The scope guard found a violation. Reply "allow"',
          workgraph_decision_gate: gate,
        },
      );
      await followUpIssue(f.dir, f.id, input, stopped, id);
      const m = f.row().metadata;
      expect(m.workgraph_guard_allowed).toBeUndefined();
      expect(m.workgraph_guard_allowed_by).toBeUndefined();
      expect(m.workgraph_decision_gate).toBe("");
      expect(m.workgraph_decision_answer).toBe(input);
    },
  );

  it("refuses a changed guard even with an unchanged decision ID", async () => {
    const f = fixture(
      {},
      {
        workgraph_decision_pending: true,
        workgraph_decision_id: "guard-run-2",
        workgraph_decision_gate: "unproven-tests",
      },
    );
    await expect(
      followUpIssue(
        f.dir,
        f.id,
        "allow",
        async () => {
          writeElsewhere(f.dir, f.id, { workgraph_decision_gate: "scope" });
          return { warning: null };
        },
        "guard-run-2",
      ),
    ).rejects.toThrow("issue changed");
    expect(f.row().metadata.workgraph_guard_allowed).toBeUndefined();
    expect(wroteReady(f)).toBe(false);
  });

  it("never grants a guard exception after an unconfirmed stop", async () => {
    const f = fixture(
      {},
      {
        workgraph_decision_pending: true,
        workgraph_decision_id: "guard-run-2",
        workgraph_decision_gate: "unproven-tests",
      },
    );
    await expect(
      followUpIssue(
        f.dir,
        f.id,
        "allow",
        async () => ({ warning: "Still stopping" }),
        "guard-run-2",
      ),
    ).rejects.toThrow("have not started");
    expect(f.row().metadata.workgraph_guard_allowed).toBeUndefined();
    expect(f.row().metadata.workgraph_decision_pending).toBe(true);
    expect(f.comments().some((c) => c.includes('"allowed":false'))).toBe(true);
    expect(wroteReady(f)).toBe(false);
  });

  it("rejects ordinary approval, follow-up, and stale answers while a decision is pending", async () => {
    const f = fixture(
      {},
      { workgraph_decision_pending: true, workgraph_decision_id: "new" },
    );
    await expect(approve(f.dir, f.id, {})).rejects.toThrow("decision");
    await expect(
      followUpIssue(f.dir, f.id, "Continue", stopped),
    ).rejects.toThrow("decision");
    await expect(
      followUpIssue(f.dir, f.id, "Continue", stopped, "old"),
    ).rejects.toThrow("decision");
    expect(f.writes()).toEqual([]);
  });

  it("keeps the question pending and records the reply if the worker cannot be stopped", async () => {
    const f = fixture(
      {},
      { workgraph_decision_pending: true, workgraph_decision_id: "d1" },
    );
    await expect(
      followUpIssue(
        f.dir,
        f.id,
        "Preserve compatibility",
        async () => ({ warning: "Worker still running" }),
        "d1",
      ),
    ).rejects.toThrow("have not started");
    expect(f.row().metadata.workgraph_decision_pending).toBe(true);
    expect(f.row().metadata.workgraph_halted).toBe(true);
    expect(f.comments().some((c) => c.includes("decision-provided"))).toBe(
      true,
    );
    expect(wroteReady(f)).toBe(false);
  });

  it("refuses a reply when another request supersedes it during cancellation", async () => {
    const f = fixture(
      {},
      { workgraph_decision_pending: true, workgraph_decision_id: "d1" },
    );
    await expect(
      followUpIssue(
        f.dir,
        f.id,
        "Continue",
        async () => {
          // The worker asked a NEW question while it was being stopped.
          writeElsewhere(f.dir, f.id, { workgraph_decision_id: "d2" });
          return { warning: null };
        },
        "d1",
      ),
    ).rejects.toThrow("issue changed");
    expect(f.row().metadata.workgraph_decision_pending).toBe(true);
    expect(wroteReady(f)).toBe(false);
  });

  it("fences and pauses a leased issue before cancelling its worker, preserving its workspace", async () => {
    const f = fixture();
    const cancel = vi.fn(async (request) => {
      // Everything a still-running worker could act on is already gone by
      // the time anyone asks it to stop.
      const row = f.row();
      expect(row.metadata.lease_epoch).toBe(4);
      expect(row.metadata.lease_holder).toBeUndefined();
      expect(row.metadata.lease_expires_at).toBeUndefined();
      expect(row.metadata.workgraph_phase).toBe("draft");
      expect(row.assignee).toBeUndefined();
      expect(row.status).toBe("open");
      expect(request).toEqual({
        issueId: f.id,
        leaseEpoch: 4,
        workflowRunId: "run/original",
      });
      return { warning: null };
    });
    const result = await haltIssue(f.dir, f.id, cancel);
    expect(result.issue.metadata.workgraph_halted).toBe(true);
    expect(result.issue.metadata.workgraph_workspace_run_id).toBe(
      "run/original",
    );
    expect(result.issue.lease?.live).not.toBe(true);
    expect(columnForIssue(result.issue)).toBe("draft");
    // The fence and pause are one write. Only the subsequent
    // acknowledgement can make this issue eligible for resume.
    expect(f.writes()).toHaveLength(2);
    expect(f.writes()[0]?.metadata).toMatchObject({
      lease_epoch: 4,
      workgraph_halt_unconfirmed: true,
      workgraph_phase: "draft",
    });
    expect(f.row().metadata.workgraph_halt_unconfirmed).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("keeps halt authoritative if a pending old lifecycle write finishes during cancellation", async () => {
    const f = fixture();
    const result = await haltIssue(f.dir, f.id, async () => {
      writeElsewhere(f.dir, f.id, { workgraph_phase: "reviewing" });
      return { warning: null };
    });
    expect(result.issue.phase).toBe("draft");
    expect(result.issue.metadata.workgraph_halted).toBe(true);
  });

  it("refuses the halt when ownership moved during cancellation", async () => {
    const f = fixture();
    await expect(
      haltIssue(f.dir, f.id, async () => {
        // A sweep reclaimed the issue under a newer epoch mid-halt.
        writeElsewhere(f.dir, f.id, { lease_epoch: 9 });
        return { warning: null };
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("allows deletion of a live issue after fencing, even if cancellation cannot be confirmed", async () => {
    const f = fixture();
    const halted = await haltIssue(f.dir, f.id, async () => ({
      warning: "Worker not reachable",
    }));
    expect(halted.warning).toContain("not reachable");
    await deleteIssue(f.dir, f.id);
    expect(showIssue(f.dir, f.id)).toBeNull();
  });

  it("reopens a completed issue with the same PR, original description and retained workspace", async () => {
    const f = fixture(
      { status: "closed", assignee: undefined },
      {
        workgraph_phase: "accepted",
        lease_holder: "",
        lease_expires_at: "",
        workgraph_finalization_result: JSON.stringify({
          data: {
            prUrl: "https://github.com/workos/workos-rust/pull/152",
            branch: "workgraph/existing",
          },
        }),
        workgraph_outcome: "abandoned",
        workgraph_outcome_status: "recorded",
      },
    );
    const instructions = `Use github:babysit.\n\n${"Keep the existing PR. ".repeat(40)}`;
    const result = await followUpIssue(f.dir, f.id, instructions, stopped);
    expect(result.issue.status).toBe("open");
    // An outcome grades one close, and the card runs again.
    expect(result.issue.metadata.workgraph_outcome).toBe("");
    expect(result.issue.metadata.workgraph_outcome_status).toBe("");
    expect(result.issue.closedAt).toBeNull();
    expect(result.issue.phase).toBe("ready");
    expect(result.issue.metadata.workgraph_halted).toBe(false);
    expect(result.issue.metadata.workgraph_workspace_run_id).toBe(
      "run/original",
    );
    expect(result.issue.description).toContain(instructions.trim());
    expect(result.issue.description).toContain(
      "https://github.com/workos/workos-rust/pull/152",
    );
    expect(result.issue.description).toContain("workgraph/existing");
    const message = f
      .comments()
      .find((c) => c.startsWith("workgraph-lease follow-up"))!;
    expect(parseTimelineComment({ text: message }).detail).toBe(
      instructions.trim(),
    );
    // A second follow-up keeps the true original, without recursively nesting messages.
    writeElsewhere(f.dir, f.id, { workgraph_workflow_run_id: "run/new" });
    const second = await followUpIssue(f.dir, f.id, "Check CI again", stopped);
    expect(second.issue.metadata.workgraph_original_description).toBe(
      "Original problem",
    );
    expect(second.issue.metadata.workgraph_workspace_run_id).toBe(
      "run/original",
    );
    expect(second.issue.description).not.toContain(instructions.trim());
  });

  it("saves instructions but stays paused when the active worker did not stop", async () => {
    const f = fixture(
      {},
      { lease_expires_at: new Date(Date.now() - 1000).toISOString() },
    );
    await expect(
      followUpIssue(f.dir, f.id, "New request", async () => ({
        warning: "Worker did not confirm stopping",
      })),
    ).rejects.toMatchObject({ status: 409 });
    expect(f.row().metadata.workgraph_halted).toBe(true);
    expect(f.row().metadata.workgraph_phase).toBe("draft");
    expect(
      f.comments().some((c) => c.includes('"instructions":"New request"')),
    ).toBe(true);
  });

  it.each(["manual", "kept", "published"])(
    "accepts feedback after the coordinator exits for a completed %s result",
    async (delivery) => {
      const f = fixture(
        { status: "closed" },
        {
          workgraph_phase: "accepted",
          workgraph_delivery: delivery,
        },
      );
      const result = await followUpIssue(
        f.dir,
        f.id,
        "Update the tests",
        async () => ({ warning: "Coordinator offline" }),
      );
      expect(result.warning).toBeNull();
      expect(result.issue.phase).toBe("ready");
      expect(result.issue.metadata.workgraph_halt_unconfirmed).toBe(false);
      expect(result.issue.metadata.workgraph_followup_instructions).toBe(
        "Update the tests",
      );
    },
  );

  it.each<Record<string, string | number | boolean>>([
    { lease_holder: "run/different" },
    { workgraph_outcome_status: "pending" },
    { workgraph_halt_unconfirmed: true },
    { workgraph_delivery: "automatic" },
    { workgraph_phase: "reviewing" },
  ])(
    "still requires confirmation when a closed card may have active work (%o)",
    async (metadata) => {
      const f = fixture(
        { status: "closed" },
        {
          workgraph_phase: "accepted",
          workgraph_delivery: "manual",
          ...metadata,
        },
      );
      const halted = await haltIssue(f.dir, f.id, async () => ({
        warning: "Coordinator offline",
      }));
      expect(halted.warning).toBe("Coordinator offline");
      expect(halted.issue.metadata.workgraph_halt_unconfirmed).toBe(true);
    },
  );

  it("keeps an unconfirmed stop blocked across retries until cancellation succeeds", async () => {
    const f = fixture();
    const fail = async () => ({ warning: "Worker did not stop" });
    await haltIssue(f.dir, f.id, fail);
    await expect(approve(f.dir, f.id, {})).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      followUpIssue(f.dir, f.id, "Try follow-up", fail),
    ).rejects.toMatchObject({ status: 409 });
    const result = await haltIssue(f.dir, f.id, stopped);
    expect(result.issue.metadata.workgraph_halt_unconfirmed).toBe(false);
    expect((await approve(f.dir, f.id, {})).phase).toBe("ready");
  });

  it("rejects empty follow-ups before any writes", async () => {
    const f = fixture();
    await expect(
      followUpIssue(f.dir, f.id, "  ", stopped),
    ).rejects.toMatchObject({ status: 400 });
    expect(f.writes()).toEqual([]);
    expect(f.comments()).toEqual([]);
  });

  it("serializes Resume behind cancellation without blocking a different issue", async () => {
    const f = fixture();
    let finish!: () => void;
    const halt = withIssueControl(f.dir, f.id, () =>
      haltIssue(
        f.dir,
        f.id,
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ warning: null });
          }),
      ),
    );
    let resumed = false;
    const resume = withIssueControl(f.dir, f.id, async () => {
      const result = await approve(f.dir, f.id, {});
      resumed = true;
      return result;
    });
    await withIssueControl(f.dir, "another-issue", async () => {});
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(resumed).toBe(false);
    finish();
    await halt;
    expect((await resume).metadata.workgraph_halted).toBe(false);
  });
});

// What a run is told when the card it follows up is a pull request. Every
// step of the run reads this text, so it is the only place the order of
// "fix, review, then merge" can be said.
describe("a follow-up on a pull request card", () => {
  const PR = "https://github.com/acme/site/pull/7";
  const ASK = "Fix what the review finds, then merge and say thanks.";

  function reviewCard(metadata: Record<string, string> = {}) {
    const dir = tmp.repo();
    const id = seed(dir, {
      title: "Review PR #7: fix login",
      description: "Imported from " + PR,
      metadata: {
        pwui_source: "github",
        pwui_source_ref: "github-pr:acme/site#7",
        pwui_source_url: PR,
        pwui_review_queue: "1",
        ...metadata,
      },
    });
    return { dir, id };
  }

  it("distinguishes pre-existing PR changes from edits in the plan", async () => {
    const base = "d".repeat(40);
    const card = reviewCard({ workgraph_base_commit: base });
    const { issue } = await followUpIssue(
      card.dir,
      card.id,
      "Check the fix",
      stopped,
    );
    expect(issue.description).toContain("original workspace base " + base);
    expect(issue.description).toContain("verification targets");
    expect(issue.description).toContain("still match the PR head");
    const missing = reviewCard({ workgraph_base_commit: "untrusted metadata" });
    const next = await followUpIssue(
      missing.dir,
      missing.id,
      "Check the fix",
      stopped,
    );
    expect(next.issue.description).not.toContain("untrusted metadata");
  });

  it("makes the card ready work that knows its pull request", async () => {
    const card = reviewCard();
    const { issue } = await followUpIssue(card.dir, card.id, ASK, stopped);
    expect(issue.phase).toBe("ready");
    expect(issue.workflowClass).toBe("planned");
    expect(issue.description).toContain(ASK);
    expect(issue.description).toContain(`Existing pull request: ${PR}`);
  });

  // An imported pull request card was never approved, so the follow-up is
  // the only moment its check can be written.
  it("carries the card's check into the write that makes it ready", async () => {
    const card = reviewCard();
    const { issue } = await followUpIssue(
      card.dir,
      card.id,
      ASK,
      stopped,
      undefined,
      {
        workgraph_check: "bun run test",
        pwui_check_auto: true,
        workgraph_phase: "draft",
      },
    );
    expect(issue.phase).toBe("ready");
    expect(issue.metadata).toMatchObject({
      workgraph_check: "bun run test",
      pwui_check_auto: true,
    });
  });

  it("says where the branch is, and which step acts on GitHub", async () => {
    const card = reviewCard();
    const { issue } = await followUpIssue(card.dir, card.id, ASK, stopped);
    expect(issue.description).toMatch(
      /opened outside this workflow\. Fetch its branch and build on its latest commit/,
    );
    expect(issue.description).toContain(GITHUB_ACTIONS_RULE);
  });

  it("reserves publication and approval for explicit operator commands", () => {
    expect(GITHUB_ACTIONS_RULE).toContain("Do not push");
    expect(GITHUB_ACTIONS_RULE).toContain(
      "host handles an explicit push after verification",
    );
  });

  // This morning's case: a review found a bug, and the run that came next was
  // never told. The findings are part of the task now.
  it("hands the run the findings of the review already done", async () => {
    const card = reviewCard({ pwui_review_state: "done" });
    addComment(
      card.dir,
      card.id,
      'pwui-review result {"findings":"[MEDIUM] Backward pagination skips a page."}',
    );
    const { issue } = await followUpIssue(card.dir, card.id, ASK, stopped);
    expect(issue.description).toContain(
      "## Findings of the review already done on this pull request",
    );
    expect(issue.description).toContain(
      "[MEDIUM] Backward pagination skips a page.",
    );
    // After the request, before the original text.
    const at = (part: string) => issue.description!.indexOf(part);
    expect(at(ASK)).toBeLessThan(at("## Findings of the review"));
    expect(at("## Findings of the review")).toBeLessThan(
      at("## Original issue"),
    );
  });

  it("adds no findings section when the review failed or never ran", async () => {
    const failed = reviewCard({ pwui_review_state: "failed" });
    addComment(
      failed.dir,
      failed.id,
      'pwui-review failed {"reason":"Timed out."}',
    );
    const none = reviewCard();
    for (const card of [failed, none]) {
      const { issue } = await followUpIssue(card.dir, card.id, ASK, stopped);
      expect(issue.description).not.toMatch(/Findings of the review/);
    }
  });

  // A card whose pull request this workflow opened already has its branch.
  it("does not send a workflow's own pull request off to fetch a branch", async () => {
    const f = fixture(
      {},
      {
        workgraph_finalization_result: JSON.stringify({
          outcome: "success",
          summary: "opened",
          data: { prUrl: PR, branch: "workgraph/wg-1" },
        }),
      },
    );
    const { issue } = await followUpIssue(f.dir, f.id, ASK, stopped);
    expect(issue.description).toContain("Existing branch: workgraph/wg-1");
    expect(issue.description).not.toMatch(/opened outside this workflow/);
    expect(issue.description).toContain(GITHUB_ACTIONS_RULE);
  });
});
