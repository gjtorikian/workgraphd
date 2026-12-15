import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, IssueStatus, WorkgraphPhase } from "../shared/types.ts";
import { normalizeIssue } from "./normalize.ts";
import { listComments, showIssue } from "./store.ts";
import {
  breakComments,
  lease,
  lifecycle,
  query,
  recordWrites,
  scratch,
  seed,
  stealAfter,
  stored,
  type Scratch,
} from "./testStore.ts";
import {
  approve,
  approveGuard,
  createStarted,
  deleteGuard,
  deleteIssue,
  HttpError,
  readyMetadata,
  setStatus,
  statusGuard,
  WORKFLOW_CLASS,
} from "./workgraph.ts";

const FUTURE = new Date(Date.now() + 300_000).toISOString();
const PAST = new Date(Date.now() - 300_000).toISOString();

function issue(overrides: Partial<Issue> = {}): Issue {
  return normalizeIssue({
    id: "proj-1",
    title: "t",
    status: "open",
    priority: 2,
    issue_type: "task",
    created_at: "2026-08-19T10:00:00Z",
    updated_at: "2026-08-19T10:00:00Z",
    ...overrides,
  }) as Issue;
}

function lifecycleIssue(
  phase: WorkgraphPhase,
  extra: Record<string, unknown> = {},
  status: IssueStatus = "open",
): Issue {
  return normalizeIssue({
    id: "proj-1",
    title: "t",
    status,
    priority: 2,
    issue_type: "task",
    created_at: "2026-08-19T10:00:00Z",
    updated_at: "2026-08-19T10:00:00Z",
    metadata: {
      workgraph_lifecycle_version: 1,
      workgraph_phase: phase,
      ...extra,
    },
  });
}

function status(e: unknown): number {
  return e instanceof HttpError ? e.status : 0;
}

describe("approveGuard", () => {
  it("allows a legacy issue with no phase", () => {
    expect(() => approveGuard(issue())).not.toThrow();
  });

  it("allows a draft issue", () => {
    expect(() => approveGuard(lifecycleIssue("draft"))).not.toThrow();
  });

  it("allows an escalated issue", () => {
    expect(() =>
      approveGuard(lifecycleIssue("escalated", {}, "blocked")),
    ).not.toThrow();
  });

  it("refuses every mid-flight phase with 409", () => {
    const midFlight: WorkgraphPhase[] = [
      "ready",
      "planning",
      "implementing",
      "reviewing",
      "revising",
      "verifying",
      "accepted",
    ];
    for (const phase of midFlight) {
      try {
        approveGuard(lifecycleIssue(phase));
        throw new Error(`expected ${phase} to be refused`);
      } catch (e) {
        expect(status(e)).toBe(409);
      }
    }
  });

  it("refuses an issue an agent currently holds", () => {
    const held = lifecycleIssue("draft", {
      lease_holder: "worker-9",
      lease_epoch: 2,
      lease_expires_at: FUTURE,
    });
    try {
      approveGuard(held);
      throw new Error("expected a live lease to be refused");
    } catch (e) {
      expect(status(e)).toBe(409);
      expect((e as Error).message).toContain("worker-9");
    }
  });

  it("allows an issue whose lease has expired", () => {
    const stale = lifecycleIssue("draft", {
      lease_holder: "worker-9",
      lease_epoch: 2,
      lease_expires_at: PAST,
    });
    expect(() => approveGuard(stale)).not.toThrow();
  });
});

describe("statusGuard", () => {
  const settable = ["open", "in_progress", "blocked", "closed"] as const;

  it("lets a legacy issue take any settable status", () => {
    for (const target of settable) {
      expect(() => statusGuard(issue(), target)).not.toThrow();
    }
  });

  it("allows the one legal human close: accepted → closed", () => {
    expect(() =>
      statusGuard(lifecycleIssue("accepted"), "closed"),
    ).not.toThrow();
  });

  it("refuses every other status on an accepted issue", () => {
    for (const target of ["open", "in_progress", "blocked"] as const) {
      expect(
        status(catchOf(() => statusGuard(lifecycleIssue("accepted"), target))),
      ).toBe(409);
    }
  });

  it("refuses closing a lifecycle issue that is not accepted", () => {
    const phases: WorkgraphPhase[] = [
      "draft",
      "ready",
      "planning",
      "implementing",
      "reviewing",
      "revising",
      "verifying",
      "escalated",
    ];
    for (const phase of phases) {
      expect(
        status(catchOf(() => statusGuard(lifecycleIssue(phase), "closed"))),
      ).toBe(409);
    }
  });

  it("refuses any write to an issue with a live lease, legacy or not", () => {
    const legacyHeld = normalizeIssue({
      id: "proj-1",
      title: "t",
      status: "in_progress",
      priority: 2,
      issue_type: "task",
      created_at: "2026-08-19T10:00:00Z",
      updated_at: "2026-08-19T10:00:00Z",
      metadata: { lease_holder: "worker-3", lease_expires_at: FUTURE },
    });
    expect(legacyHeld.legacy).toBe(true);
    for (const target of settable) {
      const e = catchOf(() => statusGuard(legacyHeld, target));
      expect(status(e)).toBe(409);
      expect((e as Error).message).toContain("worker-3");
    }
  });

  it("allows a lifecycle-free issue whose lease expired", () => {
    const stale = normalizeIssue({
      id: "proj-1",
      title: "t",
      status: "in_progress",
      priority: 2,
      issue_type: "task",
      created_at: "2026-08-19T10:00:00Z",
      updated_at: "2026-08-19T10:00:00Z",
      metadata: { lease_holder: "worker-3", lease_expires_at: PAST },
    });
    expect(() => statusGuard(stale, "closed")).not.toThrow();
  });
});

function catchOf(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return new Error("expected a throw");
}

let tmp: Scratch;
let repo: string;

beforeEach(() => {
  tmp = scratch();
  repo = tmp.repo();
});

afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});

const LOW = { riskTier: "low" } as const;

// One way to run: an agent plans the work, builds it, and it is reviewed.
describe("readyMetadata", () => {
  it("is what makes an issue dispatchable, whoever writes it", () => {
    expect(WORKFLOW_CLASS).toBe("planned");
    expect(readyMetadata()).toEqual({
      workgraph_lifecycle_version: 1,
      workgraph_phase: "ready",
      workgraph_halted: false,
      workgraph_plan_approved: false,
      workgraph_delivery: "manual",
      workgraph_workflow_class: "planned",
    });
  });

  it("carries a risk tier only when one was asserted", () => {
    expect(readyMetadata("high")).toMatchObject({
      workgraph_risk_tier: "high",
      workgraph_workflow_class: "planned",
    });
    expect("workgraph_risk_tier" in readyMetadata()).toBe(false);
  });
});

// There is no draft step: an issue is ready from its first moment.
describe("createStarted", () => {
  it("creates the issue ready, in the one insert, with what it was handed", () => {
    const issue = createStarted(repo, {
      title: "Fix the loop",
      description: "fix the loop",
      metadata: {
        workgraph_check: "npm run test",
        pwui_check_auto: true,
        // The ready keys are not the caller's to set.
        workgraph_phase: "draft",
        workgraph_workflow_class: "oneshot",
      },
    });
    expect(issue.phase).toBe("ready");
    expect(issue.workflowClass).toBe("planned");
    expect(issue.legacy).toBe(false);
    expect(stored(repo, issue.id).metadata).toEqual({
      workgraph_check: "npm run test",
      pwui_check_auto: true,
      workgraph_lifecycle_version: 1,
      workgraph_phase: "ready",
      workgraph_halted: false,
      workgraph_plan_approved: false,
      workgraph_delivery: "manual",
      workgraph_workflow_class: "planned",
    });
  });

  // Low priority work (server/triage.ts) is built without a plan. It is
  // still reviewed: the class that skips review is never written.
  it("skips the plan when told to, and never the review", () => {
    const issue = createStarted(repo, { title: "Check PR 7" }, false);
    expect(issue.phase).toBe("ready");
    expect(issue.workflowClass).toBe("reviewed");
    expect(readyMetadata(undefined, false).workgraph_workflow_class).toBe(
      "reviewed",
    );
  });

  it("says in Activity who started it", () => {
    const issue = createStarted(repo, { title: "Plan it" });
    const [note] = listComments(repo, issue.id) ?? [];
    expect(note!.text).toMatch(/^workgraph-lease approve \{/);
    expect(
      JSON.parse(note!.text.replace("workgraph-lease approve ", "")),
    ).toMatchObject({
      actor: expect.stringMatching(/^pi-workgraph-ui@/),
    });
  });

  it("still creates the issue when the Activity note cannot be written", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The trigger needs a store to live in.
    seed(repo);
    breakComments(repo);
    const issue = createStarted(repo, { title: "Quick" });
    expect(stored(repo, issue.id).metadata.workgraph_phase).toBe("ready");
  });
});

describe("approve", () => {
  // A coordinator polls this row. Stamped one key at a time, it could read an
  // issue that is `ready` with no workflow class yet and dispatch it wrong.
  it("stamps every lifecycle key in ONE write", async () => {
    const id = seed(repo, { metadata: lifecycle("draft") });
    const writes = recordWrites(repo);

    await approve(repo, id, LOW);

    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.metadata).toMatchObject({
      workgraph_lifecycle_version: 1,
      workgraph_phase: "ready",
      workgraph_risk_tier: "low",
      workgraph_workflow_class: "planned",
    });
  });

  // The card's check rides in the approval's own write: a coordinator must
  // never read a ready issue that does not have its check yet.
  it("writes what it is handed in the same write, under its own keys", async () => {
    const id = seed(repo, { metadata: lifecycle("draft") });
    const writes = recordWrites(repo);

    const issue = await approve(
      repo,
      id,
      {},
      {
        workgraph_check: "bun run test",
        pwui_check_auto: true,
        // Approval's own keys are not the caller's to set.
        workgraph_phase: "draft",
      },
    );

    expect(writes()).toHaveLength(1);
    expect(issue.phase).toBe("ready");
    expect(issue.metadata).toMatchObject({
      workgraph_check: "bun run test",
      pwui_check_auto: true,
    });
  });

  it("approves a legacy issue that has no lifecycle metadata at all", async () => {
    const id = seed(repo);
    const issue = await approve(repo, id, {});
    expect(issue.legacy).toBe(false);
    expect(issue.phase).toBe("ready");
  });

  // pi-workgraph stamps the same on every approval: a planned issue that is
  // re-approved plans afresh, and an old plan approval must not carry over
  // into implementing a plan nobody has seen.
  it("clears a stale plan approval", async () => {
    const id = seed(repo, {
      status: "blocked",
      metadata: lifecycle("escalated", { workgraph_plan_approved: true }),
    });
    await approve(repo, id, {});
    expect(stored(repo, id).metadata.workgraph_plan_approved).toBe(false);
  });

  it("409s without retrying when the post-write verify does not read ready", async () => {
    const id = seed(repo, { metadata: lifecycle("draft") });
    // Another writer claims the issue the instant the approval lands.
    stealAfter(repo, "ready", "implementing");
    const writes = recordWrites(repo);

    const e = await approve(repo, id, {
      ...LOW,
      acceptanceCriteria: "must not be written",
    }).catch((err: unknown) => err);

    expect(status(e)).toBe(409);
    expect((e as Error).message).toContain("lost a race");
    // The stamp, then the other writer's claim — and nothing after that: no
    // retry, and no acceptance criteria on an issue whose approval failed.
    expect(writes().map((write) => write.metadata.workgraph_phase)).toEqual([
      "ready",
      "implementing",
    ]);
    expect(stored(repo, id).acceptance_criteria).toBeUndefined();
    expect(listComments(repo, id)).toEqual([]);
  });

  it("reopens an escalated issue, which escalation parked as blocked", async () => {
    const id = seed(repo, {
      status: "blocked",
      metadata: lifecycle("escalated"),
    });
    const issue = await approve(repo, id, LOW);
    expect(issue.status).toBe("open");
    expect(issue.phase).toBe("ready");
  });

  it("does not write status for a plain draft", async () => {
    const id = seed(repo, { metadata: lifecycle("draft") });
    const writes = recordWrites(repo);
    await approve(repo, id, LOW);
    // The stamp only — nothing reopened, nothing else touched.
    expect(writes()).toHaveLength(1);
    expect(stored(repo, id).status).toBe("open");
  });

  it("writes acceptance criteria to its own column, after the stamp", async () => {
    const id = seed(repo, { metadata: lifecycle("draft") });
    const writes = recordWrites(repo);

    await approve(repo, id, {
      ...LOW,
      acceptanceCriteria: "  the tests pass  ",
    });

    const [stamp, criteria] = writes();
    expect(stamp!.metadata.workgraph_phase).toBe("ready");
    expect(stamp!.acceptance).toBeNull();
    expect(criteria!.acceptance).toBe("the tests pass");
    // Criteria are a column, never metadata.
    expect(JSON.stringify(stored(repo, id).metadata)).not.toContain(
      "the tests pass",
    );
  });

  it("signs its writes as pi-workgraph-ui@<hostname>", async () => {
    const id = seed(repo, { metadata: lifecycle("draft") });
    const writes = recordWrites(repo);

    await approve(repo, id, LOW);

    expect(writes()[0]!.updatedBy).toMatch(/^pi-workgraph-ui@/);
    const [comment] = listComments(repo, id);
    expect(comment!.text).toMatch(/^workgraph-lease approve \{/);
    expect(comment!.author).toMatch(/^pi-workgraph-ui@/);
  });

  it("keeps the approval when the audit comment fails", async () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const id = seed(repo, { metadata: lifecycle("draft") });
    breakComments(repo);

    const result = await approve(repo, id, LOW);

    expect(result.phase).toBe("ready");
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("AUDIT WRITE FAILED"),
    );
  });

  it("404s for an issue the store does not know", async () => {
    seed(repo);
    const e = await approve(repo, "nope-1", LOW).catch((err: unknown) => err);
    expect(status(e)).toBe(404);
  });

  it("404s in a repo that has no store at all", async () => {
    const e = await approve(tmp.repo("empty"), "nope-1", LOW).catch(
      (err: unknown) => err,
    );
    expect(status(e)).toBe(404);
  });

  it("never writes a lease key", async () => {
    // An expired lease left behind by a crashed run: approvable, and none of
    // this module's business to clean up.
    const stale = lease("workgraph-run/old", -60_000, 7);
    const id = seed(repo, { metadata: { ...lifecycle("draft"), ...stale } });

    await approve(repo, id, {
      riskTier: "medium",
      acceptanceCriteria: "criteria",
    });

    expect(stored(repo, id).metadata).toMatchObject(stale);
  });

  it("refuses a held issue without writing anything", async () => {
    const id = seed(repo, {
      metadata: { ...lifecycle("draft"), ...lease() },
    });
    const writes = recordWrites(repo);
    const e = await approve(repo, id, LOW).catch((err: unknown) => err);
    expect(status(e)).toBe(409);
    expect(writes()).toEqual([]);
  });
});

describe("deleteGuard", () => {
  const held = {
    lease_holder: "worker-5",
    lease_epoch: 2,
    lease_expires_at: FUTURE,
  };

  it("refuses while a lease is live, naming the holder", () => {
    const e = catchOf(() => deleteGuard(lifecycleIssue("implementing", held)));
    expect(status(e)).toBe(409);
    expect((e as Error).message).toContain("worker-5");
  });

  it("refuses a held legacy issue too", () => {
    const legacyHeld = normalizeIssue({
      id: "proj-1",
      title: "t",
      status: "in_progress",
      priority: 2,
      issue_type: "task",
      created_at: "2026-08-27T10:00:00Z",
      updated_at: "2026-08-27T10:00:00Z",
      metadata: held,
    });
    expect(legacyHeld.legacy).toBe(true);
    expect(status(catchOf(() => deleteGuard(legacyHeld)))).toBe(409);
  });

  /**
   * Deliberately unlike the status guard: deleting an UNHELD issue is a
   * legitimate human action at any phase. Only a live lease blocks it.
   */
  it("allows an unheld issue at every phase", () => {
    const phases: WorkgraphPhase[] = [
      "draft",
      "ready",
      "planning",
      "implementing",
      "reviewing",
      "revising",
      "verifying",
      "accepted",
      "escalated",
    ];
    for (const phase of phases) {
      expect(() => deleteGuard(lifecycleIssue(phase))).not.toThrow();
    }
  });

  it("allows a legacy issue", () => {
    expect(() => deleteGuard(issue())).not.toThrow();
  });

  it("allows an issue whose lease has expired", () => {
    const stale = lifecycleIssue("implementing", {
      lease_holder: "worker-5",
      lease_expires_at: PAST,
    });
    expect(() => deleteGuard(stale)).not.toThrow();
  });
});

describe("deleteIssue", () => {
  it("removes the issue and its trail for good", async () => {
    const id = seed(repo, { metadata: lifecycle("ready") });
    const other = seed(repo);
    await approve(repo, other, {});

    await deleteIssue(repo, id);

    expect(showIssue(repo, id)).toBeNull();
    // Nothing else in the repo is touched.
    expect(showIssue(repo, other)).not.toBeNull();
    expect(listComments(repo, other)).toHaveLength(1);
  });

  it("deletes at any phase once nobody holds the issue", async () => {
    const id = seed(repo, {
      status: "in_progress",
      metadata: { ...lifecycle("implementing"), ...lease("run/old", -1_000) },
    });
    await deleteIssue(repo, id);
    expect(showIssue(repo, id)).toBeNull();
  });

  it("leaves the issue intact when a lease is live", async () => {
    const id = seed(repo, {
      status: "in_progress",
      metadata: { ...lifecycle("implementing"), ...lease("worker-2") },
    });

    const e = await deleteIssue(repo, id).catch((err: unknown) => err);

    expect(status(e)).toBe(409);
    expect((e as Error).message).toContain("worker-2");
    expect(showIssue(repo, id)).not.toBeNull();
  });

  it("404s for an unknown issue", async () => {
    seed(repo);
    const e = await deleteIssue(repo, "nope-1").catch((err: unknown) => err);
    expect(status(e)).toBe(404);
  });
});

describe("setStatus", () => {
  it("writes the status for a legacy issue", async () => {
    const id = seed(repo);
    const issue = await setStatus(repo, id, { status: "in_progress" });
    expect(issue.status).toBe("in_progress");
    expect(
      query<{ updated_by: string }>(repo, "SELECT updated_by FROM issues")[0]!
        .updated_by,
    ).toMatch(/^pi-workgraph-ui@/);
  });

  // The one lifecycle status a human may set, and what the Done column's
  // window is measured from.
  it("closes accepted work and stamps when", async () => {
    const id = seed(repo, { metadata: lifecycle("accepted") });
    const issue = await setStatus(repo, id, { status: "closed" });
    expect(issue.status).toBe("closed");
    expect(Date.parse(issue.closedAt ?? "")).not.toBeNaN();
  });

  it("makes no write at all when the guard refuses", async () => {
    const id = seed(repo, {
      status: "in_progress",
      metadata: lease("worker-2"),
    });
    const writes = recordWrites(repo);

    const e = await setStatus(repo, id, { status: "closed" }).catch(
      (err: unknown) => err,
    );

    expect(status(e)).toBe(409);
    expect(writes()).toEqual([]);
  });
});

describe("approve: risk and priority", () => {
  it("writes priority in the SAME write as the approval metadata", async () => {
    const id = seed(repo, { priority: 2 });
    const writes = recordWrites(repo);

    await approve(repo, id, { priority: 0 });

    // One write, not two — a second is a window for the coordinator to
    // observe an approved issue at its old priority and order it wrong.
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.priority).toBe(0);
    expect(writes()[0]!.metadata.workgraph_phase).toBe("ready");
  });

  it("leaves priority alone when none was given", async () => {
    const id = seed(repo, { priority: 3 });
    await approve(repo, id, {});
    expect(stored(repo, id).priority).toBe(3);
  });

  // Metadata merges per key, so not stamping a tier is how an escalated issue
  // that already carries one keeps it instead of being silently re-graded.
  it("stamps no risk tier of its own, so an existing one survives", async () => {
    const graded = seed(repo, {
      status: "blocked",
      metadata: lifecycle("escalated", { workgraph_risk_tier: "high" }),
    });
    const ungraded = seed(repo);

    await approve(repo, graded, {});
    await approve(repo, ungraded, {});

    expect(stored(repo, graded).metadata.workgraph_risk_tier).toBe("high");
    expect(stored(repo, ungraded).metadata).not.toHaveProperty(
      "workgraph_risk_tier",
    );
  });

  // Running a card again does not change what the work is.
  it("keeps a card that skipped its plan on the no-plan path", async () => {
    const id = seed(repo, {
      status: "blocked",
      metadata: lifecycle("escalated", {
        workgraph_workflow_class: "reviewed",
      }),
    });
    const issue = await approve(repo, id, {});
    expect(issue.workflowClass).toBe("reviewed");
  });

  // A card that last ran another way runs the board's one way from now on.
  it("runs every card as planned, whatever it was before", async () => {
    const id = seed(repo, {
      status: "blocked",
      metadata: lifecycle("escalated", {
        workgraph_workflow_class: "oneshot",
      }),
    });
    const issue = await approve(repo, id, {});
    expect(issue.workflowClass).toBe("planned");
    expect(stored(repo, id).metadata.workgraph_workflow_class).toBe("planned");
  });
});
