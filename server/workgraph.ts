import { pendingDecision } from "../shared/decision.ts";
/**
 * Ordinary work graph mutations and the guards
 * that keep them from stepping on a running coordinator.
 *
 * Approve mirrors `workgraph_approve` in pi-workgraph (src/tools.ts). Status
 * writes are the human escape hatch, and are refused whenever the coordinator
 * or an executor could plausibly own the issue.
 *
 * INVARIANT: this module writes `workgraph_*` metadata in exactly two places,
 * which share `readyMetadata`: the single metadata patch in `approve`, and
 * the insert in `createStarted`. It NEVER writes the three lease keys
 * anywhere. Explicit human interruption lives in issueControl.ts.
 */
import os from "node:os";
import { isHalted, haltUnconfirmed } from "../shared/control.ts";
import type {
  ApproveRequest,
  Issue,
  RiskTier,
  SetStatusRequest,
  WorkflowClass,
} from "../shared/types.ts";
import { HttpError } from "./httpError.ts";
import {
  LIFECYCLE_VERSION_KEY,
  PHASE_KEY,
  RISK_TIER_KEY,
  WORKFLOW_CLASS_KEY,
  normalizeIssue,
} from "./normalize.ts";
import {
  addComment,
  createIssue,
  deleteIssue as deleteFromStore,
  patchIssue,
  showIssue,
  type CreateIssueInput,
  type MetadataValue,
} from "./store.ts";

export { HttpError };

/** `pi-workgraph-ui@<hostname>` — how this UI signs its writes. */
export function uiActor(): string {
  return `pi-workgraph-ui@${os.hostname()}`;
}

const APPROVABLE_PHASES = new Set(["draft", "escalated"]);

/**
 * How work on this board runs: an agent writes a plan, builds it, and the
 * result is reviewed. Nobody chooses that, and nothing skips the review.
 */
export const WORKFLOW_CLASS: WorkflowClass = "planned";
/**
 * The one exception: low priority work (server/triage.ts) is built without a
 * plan, because a plan would cost more than it saves. It is still reviewed.
 * pi-workgraph's third class, which skips review, is never written here.
 */
export const NO_PLAN_CLASS: WorkflowClass = "reviewed";

/** The class for work that does, or does not, get a plan first. */
export function workflowClassFor(plan: boolean): WorkflowClass {
  return plan ? WORKFLOW_CLASS : NO_PLAN_CLASS;
}

/**
 * The metadata that puts an issue in the ready pool. One function, because an
 * issue run again after the fact and one that starts the moment it is added
 * must look the same to a coordinator.
 */
export function readyMetadata(
  riskTier?: RiskTier,
  plan = true,
): Record<string, MetadataValue> {
  return {
    [LIFECYCLE_VERSION_KEY]: 1,
    [PHASE_KEY]: "ready",
    workgraph_halted: false,
    workgraph_delivery: "manual",
    // A plan approval from an earlier attempt must never carry over: work
    // that runs again plans afresh (pi-workgraph stamps the same).
    workgraph_plan_approved: false,
    // Omitted entirely when nothing was asserted: pi-workgraph reads a
    // missing key as medium, so an invented value would be worse than none.
    ...(riskTier ? { [RISK_TIER_KEY]: riskTier } : {}),
    [WORKFLOW_CLASS_KEY]: workflowClassFor(plan),
  };
}

/** The line in Activity that says who made an issue ready, and as what.
 * Loud but non-blocking: the write it describes is already durable, and a
 * broken audit surface must not undo it or report it as a failure. */
function recordApproval(
  cwd: string,
  id: string,
  audit: Record<string, unknown>,
  actor: string,
): void {
  try {
    addComment(
      cwd,
      id,
      `workgraph-lease approve ${JSON.stringify({ ...audit, actor })}`,
      actor,
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(
      `[pi-workgraph-ui] AUDIT WRITE FAILED (approve ${id}): ${message}`,
    );
  }
}

/**
 * Create an issue that is ready from its first moment.
 *
 * There is no draft step on this board: whoever adds work is asking for it,
 * and it runs. The insert carries the metadata an approval writes, so the
 * issue never exists unapproved and no coordinator can see it half-made.
 * `input.metadata` is whatever else belongs in that insert (where the work
 * came from, the card's check); the ready keys win.
 */
export function createStarted(
  cwd: string,
  input: CreateIssueInput,
  /** False only for work triage called low priority. */
  plan = true,
): Issue {
  const actor = uiActor();
  const issue = normalizeIssue(
    createIssue(
      cwd,
      {
        ...input,
        metadata: { ...input.metadata, ...readyMetadata(undefined, plan) },
      },
      actor,
    ),
  );
  recordApproval(
    cwd,
    issue.id,
    { workflowClass: workflowClassFor(plan), acceptanceCriteria: null },
    actor,
  );
  return issue;
}

/** The phase guard, split out so it is unit-testable without a store. */
export function approveGuard(issue: Issue): void {
  if (pendingDecision(issue))
    throw new HttpError(
      409,
      "Answer the decision request in the issue before resuming it.",
    );
  if (haltUnconfirmed(issue))
    throw new HttpError(
      409,
      "The previous worker has not confirmed stopping. Retry Halt before resuming this issue.",
    );
  if (issue.lease?.live) {
    throw new HttpError(
      409,
      `${issue.id} is held by ${issue.lease.holder} until ${issue.lease.expiresAt} — ` +
        `an agent owns this issue right now.`,
    );
  }
  if (
    !isHalted(issue) &&
    issue.phase !== null &&
    !APPROVABLE_PHASES.has(issue.phase)
  ) {
    throw new HttpError(
      409,
      `Cannot approve ${issue.id}: approval moves draft, legacy, or escalated ` +
        `issues to ready, but its phase is "${issue.phase}". Mid-flight work is ` +
        `recovered with workgraph_override (action: release) in pi.`,
    );
  }
}

/**
 * Whether a human may write `status` on this issue.
 *
 * Live lease → never. Lifecycle issues → only the one legal human close
 * (`accepted` → `closed`); every other transition belongs to the coordinator.
 * Legacy issues (no lifecycle metadata) → anything.
 */
export function statusGuard(
  issue: Issue,
  status: SetStatusRequest["status"],
): void {
  if (issue.lease?.live) {
    throw new HttpError(
      409,
      `${issue.id} is held by ${issue.lease.holder} until ${issue.lease.expiresAt} — ` +
        `releasing or closing it is the lease holder's job.`,
    );
  }
  if (issue.legacy) return;
  if (status === "closed" && issue.phase === "accepted") return;
  throw new HttpError(
    409,
    `${issue.id} is lifecycle-managed (phase ${issue.phase ?? "unset"}); the ` +
      `coordinator owns its transitions. The only status a human may set is ` +
      `closed, and only once the issue is accepted.`,
  );
}

function requireIssue(cwd: string, id: string): Issue {
  const raw = showIssue(cwd, id);
  if (!raw) throw new HttpError(404, `No issue ${id} in this repo`);
  return normalizeIssue(raw);
}

/**
 * Approve a draft / legacy / escalated issue into the dispatchable ready pool.
 * Ordering matters and mirrors pi-workgraph:
 *
 *  1. read + guard, 2. one metadata write, 3. verify (a lost race is reported,
 *  never retried), 4. reopen if it was escalated and record acceptance
 *  criteria — AFTER the guarded write, because criteria written first would
 *  land on an issue whose approval then failed, 5. best-effort audit comment.
 */
export async function approve(
  cwd: string,
  id: string,
  req: ApproveRequest,
  extra: Record<string, MetadataValue> = {},
): Promise<Issue> {
  return approveSync(cwd, id, req, extra);
}
export function approveSync(
  cwd: string,
  id: string,
  req: ApproveRequest,
  /** More metadata for the same write: today the card's check
   * (server/projectCheck.ts). Approval's own keys win over it. */
  extra: Record<string, MetadataValue> = {},
): Issue {
  const before = requireIssue(cwd, id);
  approveGuard(before);

  const riskTier = req.riskTier;
  // Work that skipped its plan the first time skips it again: running a card
  // again does not change what the work is.
  const plan = before.workflowClass !== NO_PLAN_CLASS;
  const actor = uiActor();

  // ONE statement = ONE row write. Splitting this into several would give a
  // concurrent coordinator a window to observe a half-approved issue — which
  // is why priority rides along here as a column rather than a second write.
  patchIssue(
    cwd,
    id,
    {
      metadata: { ...extra, ...readyMetadata(riskTier, plan) },
      fields: req.priority === undefined ? {} : { priority: req.priority },
    },
    actor,
  );

  const verified = requireIssue(cwd, id);
  if (verified.phase !== "ready") {
    throw new HttpError(
      409,
      `Approval of ${id} lost a race: expected phase "ready" after the write ` +
        `but read "${verified.phase ?? "unset"}". Another writer owns this ` +
        `issue — re-read the board before trying again.`,
    );
  }

  const acceptance = req.acceptanceCriteria?.trim();
  // Escalation parks the issue as `blocked`, and a blocked issue never
  // re-enters the ready pool however good its metadata looks.
  const reopen = before.phase === "escalated";
  if (reopen || acceptance) {
    patchIssue(
      cwd,
      id,
      {
        fields: {
          ...(reopen ? { status: "open" } : {}),
          ...(acceptance ? { acceptance } : {}),
        },
      },
      actor,
    );
  }

  recordApproval(
    cwd,
    id,
    {
      riskTier,
      workflowClass: workflowClassFor(plan),
      acceptanceCriteria: acceptance ?? null,
    },
    actor,
  );

  return requireIssue(cwd, id);
}

export async function setStatus(
  cwd: string,
  id: string,
  req: SetStatusRequest,
): Promise<Issue> {
  const before = requireIssue(cwd, id);
  statusGuard(before, req.status);
  patchIssue(cwd, id, { fields: { status: req.status } }, uiActor());
  return requireIssue(cwd, id);
}

/**
 * Deleting is guarded ONLY by the lease.
 *
 * Unlike a status write there is no phase rule: a human removing an issue that
 * nobody holds is legitimate at any phase. What must never happen is yanking
 * an issue out from under a running agent, so a live lease refuses.
 */
export function deleteGuard(issue: Issue): void {
  if (issue.lease?.live) {
    throw new HttpError(
      409,
      `${issue.id} is held by ${issue.lease.holder} until ${issue.lease.expiresAt} — ` +
        `an agent is working on it right now.`,
    );
  }
}

/** Remove an issue for good, with its comments and dependency edges. */
export async function deleteIssue(cwd: string, id: string): Promise<void> {
  const before = requireIssue(cwd, id);
  deleteGuard(before);
  deleteFromStore(cwd, id);
}
