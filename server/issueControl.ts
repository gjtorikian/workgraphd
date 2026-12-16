import { normalizeIssue } from "./normalize.ts";
import { latestReviewNote } from "./reviewNotes.ts";
import {
  atomic,
  addComment,
  patchIssue,
  showIssue,
  type MetadataValue,
} from "./store.ts";
import { HttpError, uiActor, WORKFLOW_CLASS } from "./workgraph.ts";
import { issuePullRequest } from "../shared/pullRequest.ts";
import { finalizationReceipt } from "../shared/finalization.ts";
import { OUTCOME_KEY, OUTCOME_STATUS_KEY } from "../shared/outcome.ts";
import { isReviewQueue } from "../shared/source.ts";
import type { Issue } from "../shared/types.ts";
import type { HaltCommand } from "../shared/control.ts";
import { pendingDecision } from "../shared/decision.ts";

type Cancel = (
  request: Omit<HaltCommand, "requestId">,
) => Promise<{ warning: string | null }>;
const operations = new Map<string, Promise<unknown>>();
/** Hold the whole halt/delete/follow-up operation, not just individual store
 * writes, so a fast Resume cannot race a still-pending cancellation. */
export function withIssueControl<T>(
  cwd: string,
  id: string,
  action: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([cwd, id]);
  const current = (operations.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(action);
  operations.set(key, current);
  void current
    .finally(() => {
      if (operations.get(key) === current) operations.delete(key);
    })
    .catch(() => {});
  return current;
}
function readIssue(cwd: string, id: string): Issue {
  const raw = showIssue(cwd, id);
  if (!raw) throw new HttpError(404, `No issue ${id} in this repo`);
  return normalizeIssue(raw);
}

export async function haltIssue(
  cwd: string,
  id: string,
  cancel: Cancel,
  guard?: () => void,
): Promise<{ issue: Issue; warning: string | null }> {
  const { before, epoch, workflowRunId } = atomic(cwd, () => {
    guard?.();
    const before = readIssue(cwd, id);
    const epoch = Math.max(0, Number(before.metadata.lease_epoch) || 0) + 1;
    const at = new Date().toISOString();
    const rawRun = before.metadata.workgraph_workflow_run_id;
    const workflowRunId =
      typeof rawRun === "string" && rawRun ? rawRun : undefined;
    // Explicit human override: fence old results and remove the issue from
    // dispatch BEFORE cancelling. A failed/disconnected worker cannot renew or
    // publish under the previous epoch, nor can this issue be picked up again.
    // One row write: the fence, the un-assign, and the phase land together.
    patchIssue(
      cwd,
      id,
      {
        metadata: {
          workgraph_lifecycle_version: 1,
          workgraph_phase: "draft",
          workgraph_halted: true,
          workgraph_halt_unconfirmed: true,
          ...(workflowRunId && !before.metadata.workgraph_workspace_run_id
            ? { workgraph_workspace_run_id: workflowRunId }
            : {}),
          workgraph_halted_at: at,
          workgraph_active_execution_id: "",
          lease_epoch: epoch,
        },
        unset: ["lease_holder", "lease_expires_at"],
        fields: { status: "open", assignee: null },
      },
      uiActor(),
    );
    return { before, epoch, workflowRunId };
  });
  // Judgment closes a manual run without clearing the last holder in the
  // store. The coordinator may already have exited by the next follow-up.
  // Only that completed run's own lease is historical. A different holder,
  // pending outcome or earlier unconfirmed stop still requires cancellation.
  const delivery = before.metadata.workgraph_delivery;
  const finished =
    before.status === "closed" &&
    before.phase === "accepted" &&
    (delivery === "manual" ||
      delivery === "kept" ||
      delivery === "published") &&
    before.metadata[OUTCOME_STATUS_KEY] !== "pending" &&
    workflowRunId !== undefined &&
    before.lease?.holder === workflowRunId;
  const mayBeRunning =
    before.metadata.workgraph_halt_unconfirmed === true ||
    before.metadata.workgraph_halt_unconfirmed === "true" ||
    (Boolean(before.lease?.holder) && !finished) ||
    ["planning", "implementing", "reviewing", "revising", "verifying"].includes(
      before.phase ?? "",
    );
  let warning: string | null = null;
  try {
    const result = await cancel({
      issueId: id,
      leaseEpoch: epoch,
      ...(workflowRunId ? { workflowRunId } : {}),
    });
    if (mayBeRunning) warning = result.warning;
  } catch (e) {
    if (mayBeRunning)
      warning = `The issue is halted, but its worker could not be stopped: ${e instanceof Error ? e.message : String(e)}`;
  }
  return atomic(cwd, () => {
    const fenced = readIssue(cwd, id);
    if (
      Number(fenced.metadata.lease_epoch) !== epoch ||
      !fenced.metadata.workgraph_halted
    )
      throw new HttpError(409, "Halt superseded");
    {
      patchIssue(
        cwd,
        id,
        { metadata: { workgraph_halt_unconfirmed: Boolean(warning) } },
        uiActor(),
      );
    }
    const after = readIssue(cwd, id);
    if (Number(after.metadata.lease_epoch) !== epoch)
      throw new HttpError(
        409,
        "The issue changed ownership during the halt. Refresh and try again.",
      );
    // An already-pending lifecycle write can finish while cancellation is in
    // flight. Restore the paused phase only while our fencing epoch still owns it.
    if (after.phase !== "draft")
      patchIssue(
        cwd,
        id,
        { metadata: { workgraph_phase: "draft" } },
        uiActor(),
      );
    try {
      addComment(
        cwd,
        id,
        `workgraph-lease halted ${JSON.stringify({ workflowRunId, reason: "Halted by the user", priorPhase: before.phase, epoch, warning })}`,
        uiActor(),
      );
    } catch (e) {
      console.error(`[pi-workgraph-ui] halt audit failed for ${id}:`, e);
    }
    return { issue: readIssue(cwd, id), warning };
  });
}

/** Follow-ups keep the same local boundary as a new implementation.
 * A linked PR supplies context, never permission to update its branch. */
export const GITHUB_ACTIONS_RULE =
  "Keep changes local for checks and independent review. Do not push, publish a PR, approve, merge or post comments. The host handles an explicit push after verification. Finish local work without asking for a delivery decision.";

/** How much of a review a follow-up carries. Its card keeps all of it. */
const MAX_REVIEW_CHARS = 12_000;

/** The findings of the card's latest finished review, or "" when it has
 * none. A failed review found nothing a run can act on. */
function reviewFindings(cwd: string, id: string): string {
  let note: ReturnType<typeof latestReviewNote>;
  try {
    note = latestReviewNote(cwd, id);
  } catch {
    return "";
  }
  if (note?.kind !== "result") return "";
  return note.findings.length > MAX_REVIEW_CHARS
    ? `${note.findings.slice(0, MAX_REVIEW_CHARS).trimEnd()}\n[cut short; the card's Activity has all of it]`
    : note.findings;
}

// Match pi-workgraph's decision metadata. A question written by a worker
// can sound like a guard prompt. Its text never identifies or permits a gate.
function diffGuards(value: unknown) {
  if (typeof value !== "string") return [];
  const names = value.split(",").map((g) => g.trim());
  return names.every((g) =>
    ["unproven-tests", "weakened-tests", "scope"].includes(g),
  )
    ? [...new Set(names)]
    : [];
}

export async function followUpIssue(
  cwd: string,
  id: string,
  instructions: string,
  cancel: Cancel,
  decisionId?: string,
  /** More metadata for the write that makes the issue Ready: today the
   * card's check (server/projectCheck.ts). The follow-up's own keys win. */
  extra: Record<string, MetadataValue> = {},
  guard?: () => void,
): Promise<{ issue: Issue; warning: string | null }> {
  const text = instructions.trim();
  if (!text || text.length > 20_000)
    throw new HttpError(
      400,
      "Follow-up instructions must contain 1–20,000 characters.",
    );
  const before = readIssue(cwd, id);
  const decision = pendingDecision(before);
  if (
    decisionId !== undefined
      ? !decision || decision.id !== decisionId
      : decision
  )
    throw new HttpError(
      409,
      "Answer the current decision request before resuming. Refresh the issue and try again.",
    );
  const gate = before.metadata.workgraph_decision_gate;
  const gates = decision?.id.startsWith("guard-") ? diffGuards(gate) : [];
  const allow = gates.length > 0 && text.toLowerCase() === "allow";
  const decisionChanged = (issue: Issue) => {
    const current = pendingDecision(issue);
    return (
      current?.id !== decision?.id ||
      current?.question !== decision?.question ||
      (decision && issue.metadata.workgraph_decision_gate !== gate)
    );
  };
  const instructionsForRun = decision
    ? `Decision requested:\n${decision.question}\n\nUser decision:\n${text}\n\nContinue the original task following this decision.`
    : text;
  const original =
    typeof before.metadata.workgraph_original_description === "string"
      ? before.metadata.workgraph_original_description
      : (before.description ?? "");
  const pr = issuePullRequest(before);
  const receipt = finalizationReceipt(before.metadata);
  const branch =
    receipt.branch ??
    (typeof before.metadata.workgraph_followup_branch === "string"
      ? before.metadata.workgraph_followup_branch
      : undefined);
  // The scope check compares against the retained checkout's original
  // base. Files already changed on a PR can otherwise look like new edits.
  const base = before.metadata.workgraph_base_commit;
  const scopeBase =
    typeof base === "string" && /^[0-9a-f]{40}$/.test(base)
      ? "the original workspace base " + base
      : "the original workspace base";
  const context = [
    pr ? `Existing pull request: ${pr.url}` : "",
    pr
      ? `The scope check compares the final tree with ${scopeBase}. When planning, inspect the existing PR diff. List files that must stay as they arrived as verification targets and confirm they still match the PR head. Keep these separate from files you intend to edit.`
      : "",
    branch ? `Existing branch: ${branch}` : "",
    // A review card's pull request was opened by someone else, so no step of
    // this workflow has its branch yet.
    pr && !branch && isReviewQueue(before)
      ? "This pull request was opened outside this workflow. Fetch its branch and build on its latest commit, in the isolated workspace."
      : "",
    // Every step of a run reads this description, so it says which step
    // does the things on GitHub. See GITHUB_ACTIONS_RULE.
    GITHUB_ACTIONS_RULE,
  ]
    .filter(Boolean)
    .join("\n");
  // A run that follows a review should start from what the review found,
  // not find it again or, worse, never find it.
  const reviewed = isReviewQueue(before) ? reviewFindings(cwd, id) : "";
  const description = [
    "## Current follow-up request",
    instructionsForRun,
    "Continue from the existing work. The request above is the task for this run; the original issue below describes earlier work. Preserve existing changes and use the linked pull request and branch when present.",
    context,
    reviewed
      ? `## Findings of the review already done on this pull request\n\nThese are part of the task: deal with each one, by fixing it or by saying in your report why it does not need a fix.\n\n${reviewed}`
      : "",
    "## Original issue",
    original,
  ]
    .filter(Boolean)
    .join("\n\n");
  const halted = await haltIssue(cwd, id, cancel, () => {
    guard?.();
    const live = readIssue(cwd, id);
    if (live.updatedAt !== before.updatedAt || decisionChanged(live))
      throw new HttpError(409, "Issue changed");
  });
  if (decisionChanged(halted.issue))
    throw new HttpError(
      409,
      "The issue changed while stopping the worker. Refresh and try again.",
    );
  const recordReply = (allowed: boolean) => {
    const event = {
      instructions: text,
      ...(decision
        ? { decisionId: decision.id, question: decision.question }
        : {}),
      ...(gates.length ? { gates, allowed } : {}),
      prUrl: pr?.url,
      branch,
    };
    addComment(
      cwd,
      id,
      `workgraph-lease ${decision ? "decision-provided" : "follow-up"} ${JSON.stringify(event)}`,
      uiActor(),
    );
  };
  if (halted.warning) {
    recordReply(false);
    throw new HttpError(
      409,
      `${halted.warning} Your instructions were saved in Activity and have not started.`,
    );
  }
  return atomic(cwd, () => {
    const current = readIssue(cwd, id);
    if (
      Number(current.metadata.lease_epoch) !==
        Number(halted.issue.metadata.lease_epoch) ||
      decisionChanged(current)
    )
      throw new HttpError(
        409,
        "The issue changed while saving your instructions. Refresh and try again.",
      );
    // Save the reply and the permission in the same transaction, before
    // making work available. A stale reply cannot authorize a different gate.
    recordReply(allow);
    const permitted = new Set(
      diffGuards(current.metadata.workgraph_guard_allowed),
    );
    if (allow) for (const guard of gates) permitted.add(guard);
    patchIssue(
      cwd,
      id,
      {
        metadata: {
          workgraphd_push_request: "",
          ...extra,
          workgraph_original_description: original,
          ...(pr ? { workgraph_followup_pr_url: pr.url } : {}),
          ...(branch ? { workgraph_followup_branch: branch } : {}),
          workgraph_followup_instructions: instructionsForRun,
          ...(decision
            ? {
                workgraph_decision_pending: false,
                workgraph_decision_answer: text,
                workgraph_decision_answered_at: new Date().toISOString(),
                workgraph_decision_gate: "",
                ...(allow
                  ? {
                      workgraph_guard_allowed: [...permitted].join(","),
                      workgraph_guard_allowed_by: uiActor(),
                    }
                  : {}),
              }
            : {}),
          workgraph_followup_at: new Date().toISOString(),
          workgraph_halted: false,
          workgraph_phase: "ready",
          // A card that has run keeps the way it ran. One that has not (a
          // pull request card) runs the board's one way.
          workgraph_workflow_class: before.workflowClass ?? WORKFLOW_CLASS,
          workgraph_delivery: "manual",
          workgraph_failure_fingerprint: "",
          workgraph_attempt: 0,
          workgraph_active_execution_id: "",
          // A follow-up on planned work plans afresh, like any re-approval.
          workgraph_plan_approved: false,
          // An outcome grades one close, and this card is about to run again.
          // pi-workgraph clears a key by writing "" (its override release).
          [OUTCOME_KEY]: "",
          [OUTCOME_STATUS_KEY]: "",
        },
        fields: { description, status: "open" },
      },
      uiActor(),
    );
    return { issue: readIssue(cwd, id), warning: halted.warning };
  });
}
