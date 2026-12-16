import { pushReceipt } from "./push.ts";
import {
  acceptedProof,
  canDeliver,
  waitingForDelivery,
  type DeliverySource,
} from "./delivery.ts";
import { TASKS, reviewPlan } from "./taskPlan.ts";
import { namedReviewWorkspace } from "./workspaces.ts";
import { mergeBinding } from "./reconcile.ts";
import { linkedPull, pullSummary } from "./pulls.ts";
import type { Tasks } from "./tasks.ts";
import type { Briefs } from "./brief.ts";
import type { Worktrees } from "./worktrees.ts";
import { repository } from "./projects.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { attentionFor, nextStep } from "../../shared/attention.ts";
import { columnForIssue, isMerged } from "../../shared/columns.ts";
import { repoRuns, needsLaunch } from "../../shared/board/work.ts";
import { haltUnconfirmed, isHalted } from "../../shared/control.ts";
import { executionForIssue, executionView } from "../../shared/execution.ts";
import { pendingDecision } from "../../shared/decision.ts";
import {
  issuePullRequest,
  parsePullRequestUrl,
} from "../../shared/pullRequest.ts";
import { reviewInFlight, reviewState } from "../../shared/review.ts";
import { isReviewQueue, SOURCE_KEY } from "../../shared/source.ts";
import type { Issue, RunStatus, RunSummary } from "../../shared/types.ts";
import { collectWork } from "../work.ts";
import { approveGuard } from "../workgraph.ts";
import { showIssue, listComments } from "../store.ts";
import { normalizeIssue } from "../normalize.ts";
import { buildTimeline } from "../timeline.ts";
import { readPlanArtifact } from "../planArtifacts.ts";
import { latestReviewNote } from "../reviewNotes.ts";
import { HttpError } from "../httpError.ts";
import type { Registry } from "../registry.ts";
import type { ProjectStore } from "../projectStore.ts";
import type { PullRequestCache } from "../pullRequests.ts";
import { openPulls } from "../github.ts";
import { hash, clean, Journal, settled } from "./journal.ts";
import { acceptedReview, workerReport } from "./workerReport.ts";

const exec = promisify(execFile);
export const allCommands = [
  "run",
  "create",
  "deliver",
  "import",
  "review",
  "review-batch",
  "review-edits",
  "review-again",
  "reconcile",
  "answer",
  "follow-up",
  "halt",
  "resume",
  "approve-plan",
  "reject-plan",
  "close",
  "merge",
  "delete",
  "start-coordinator",
  "stop-coordinator",
  "project-add",
  "project-remove",
  "workspace-add",
  "workspace-remove",
];
export function planningFor(i: Issue) {
  if (!i.metadata.workgraph_delivery) return;
  const score = i.metadata.pwui_triage_low;
  const note =
    typeof score === "number"
      ? " · System One scored low priority " + Math.round(score * 100) + "%"
      : "";
  if (i.workflowClass === "reviewed") return "Skipped written plan" + note;
  if (i.workflowClass === "planned") return "Plan first" + note;
}
export function planAt(path: string, id: string) {
  const last = listComments(path, id)
    .filter((c) => c.text.startsWith("workgraph-plan plan "))
    .at(-1);
  if (!last) return;
  try {
    const data = JSON.parse(last.text.slice("workgraph-plan plan ".length));
    const strings = (v: unknown) =>
      v === undefined ||
      (Array.isArray(v) && v.every((x) => typeof x === "string"));
    const valid =
      Array.isArray(data.steps) &&
      data.steps.length > 0 &&
      data.steps.every(
        (s: any) =>
          typeof s?.description === "string" &&
          strings(s.targets) &&
          (s.rationale === undefined || typeof s.rationale === "string"),
      ) &&
      strings(data.risks);
    return {
      id: hash(last.id, last.text),
      valid,
      text: clean(JSON.stringify(data, null, 2), 100000),
    };
  } catch {
    return {
      id: hash(last.id, last.text),
      valid: false,
      text: "Unreadable plan",
    };
  }
}
function actions(i: Issue, plan?: ReturnType<typeof planAt>) {
  if (reviewInFlight(i)) return [];
  if (haltUnconfirmed(i)) return ["halt"];
  const a = ["delete"];
  if (waitingForDelivery(i))
    return ["follow-up", "close", ...(canDeliver(i) ? ["deliver"] : [])];
  // Merged questions and plans remain in the audit. The issue no longer
  // presents those decisions, even when the stored row predates the merge.
  if (
    isMerged(i) &&
    columnForIssue(i) === "done" &&
    (pendingDecision(i) || i.phase === "plan_review")
  )
    return a;
  const d = pendingDecision(i);
  if (i.status !== "closed") a.push("halt");
  if (d) {
    if (d.id.trim()) a.push("answer");
    return a;
  }
  a.push("follow-up");
  const review = isReviewQueue(i) && !i.metadata.workgraph_followup_at;
  if (!review && i.status !== "closed")
    try {
      approveGuard(i);
      a.push("resume");
    } catch {
      /* Guard controls availability. */
    }
  // An archive keeps failure evidence and the checkout. Never use it to
  // cancel an active claim, answer a question or approve a plan.
  if (
    !i.lease?.holder &&
    i.status !== "closed" &&
    (i.phase === "accepted" ||
      (i.status === "blocked" && i.phase === "escalated") ||
      (i.status === "open" && i.phase === "draft" && isHalted(i)))
  )
    a.push("close");
  if (i.phase === "plan_review" && plan && !i.lease?.holder) {
    a.push("reject-plan");
    if (plan.valid) a.push("approve-plan");
  }
  if (
    review &&
    i.status !== "closed" &&
    issuePullRequest(i) &&
    !["CLOSED", "MERGED"].includes(i.pullRequest?.state || "")
  ) {
    a.push("review");
    if (reviewState(i)) a.push("review-again");
    if (
      reviewState(i) === "done" &&
      i.metadata.workgraphd_review_head &&
      i.metadata.workgraphd_review_head !== i.metadata.workgraphd_outdated
    )
      a.push("merge");
  }
  return a;
}
export class View {
  tasks?: Tasks;
  briefs?: Briefs;
  worktrees?: Worktrees;
  refreshPulls?: () => Promise<void>;
  repos = new Map<string, string>();
  registrations = new Map<string, string>();
  artifacts = new Map<
    string,
    () => Promise<{ artifact: object; text: string; truncated: boolean }>
  >();
  constructor(
    readonly hostId: string,
    readonly instanceId: string,
    readonly active: boolean,
    readonly registry: Registry,
    readonly store: ProjectStore,
    readonly status: (id: string) => RunStatus,
    readonly cache: PullRequestCache,
    readonly journal: Journal,
    readonly reviewSession?: {
      url: string;
      headSha: string;
      allowMerge: boolean;
    },
  ) {}
  init() {
    for (const entry of this.registry.list()) {
      const repo = repository(entry.path);
      if (repo) this.repos.set(entry.id, repo);
    }
  }
  entry(p: string) {
    const v = this.registry.get(p);
    if (!v) throw new HttpError(404, "Unknown project");
    return v;
  }
  project(p: string, run = this.status(p) as RunSummary) {
    const s = this.store.summary(p);
    return {
      projectId: p,
      name: this.entry(p).name,
      githubRepository: this.repos.get(p),
      group: this.registry
        .getLayout()
        .sections.find((g) => g.projectIds.includes(p))?.name,
      version: hash(
        p,
        this.instanceId,
        this.registrations.get(p),
        run.state,
        run.startedAt,
        run.autoPaused,
      ),
      coordinator: run.state,
      autoPaused: !!run.autoPaused,
      stale: !s || !!s.error,
      refreshedAt: s?.refreshedAt ?? undefined,
    };
  }
  raw(p: string, id: string) {
    const row = showIssue(this.entry(p).path, id);
    if (!row) throw new HttpError(404, "Issue not found");
    const issue = normalizeIssue(row);
    const ref = issuePullRequest(issue);
    if (ref) issue.pullRequest = this.cache.get(ref.url);
    return issue;
  }
  card(
    p: string,
    i: Issue,
    run: RunSummary = this.status(p),
    time = Date.now(),
    stale = false,
  ) {
    const phase = i.phase,
      m = i.metadata,
      id = i.id;
    const column = columnForIssue(i);
    const decision = pendingDecision(i);
    const plan =
      phase === "plan_review" && !stale
        ? planAt(this.entry(p).path, id)
        : undefined;
    const ref = issuePullRequest(i);
    const pullRequest = ref
      ? linkedPull(
          ref.url,
          typeof m.workgraphd_delivery_commit === "string"
            ? m.workgraphd_delivery_commit
            : typeof m.workgraphd_review_head === "string"
              ? m.workgraphd_review_head
              : undefined,
          i.pullRequest,
        )
      : undefined;
    const version = hash(
      p,
      id,
      i.createdAt,
      i.status,
      phase,
      i.description,
      i.acceptance,
      m.lease_epoch,
      m.lease_holder,
      m.workgraph_workflow_run_id,
      m.workgraph_active_execution_id,
      m.workgraph_halted_at,
      haltUnconfirmed(i),
      plan?.id,
      decision,
      // Preserve existing target versions across upgrades. New commits
      // invalidate a pending action, refreshing check timestamps does not.
      pullRequest && {
        url: pullRequest.url,
        state: pullRequest.state,
        headSha: pullRequest.headSha,
        githubHead: pullRequest.githubHead,
      },
      m.pwui_review_at,
      m.pwui_review_state,
      m.workgraphd_outdated,
      m.workgraph_followup_at,
      ...(m.workgraphd_push_request ? [m.workgraphd_push_request] : []),
      ...(m.workgraph_delivery
        ? [
            i.title,
            m.workgraph_delivery,
            m.workgraph_accepted_tree,
            m.workgraph_result_tree,
            m.workgraph_base_tree,
            m.workgraph_base_commit,
          ]
        : []),
    );
    const push = pushReceipt(this, p, i);
    const ready = waitingForDelivery(i);
    const verified = ready && !stale && !!acceptedProof(this.entry(p).path, i);
    const reason = ready
      ? verified
        ? "verified"
        : "escalated"
      : attentionFor(i, time);
    const kind = reason === "decision" && !decision?.id ? "escalated" : reason;
    const uid = this.journal.attention(
      hash(this.hostId, p, id),
      kind &&
        hash(
          kind,
          decision?.id,
          plan?.id,
          m.pwui_review_at,
          m.workgraph_halted_at,
          m.workgraph_workflow_run_id,
          m.lease_epoch,
        ),
    );
    const outdated =
      !!m.workgraphd_review_head &&
      (m.workgraphd_outdated === m.workgraphd_review_head ||
        pullRequest?.changed);
    const github = pullSummary(pullRequest);
    const attention = kind
      ? {
          kind,
          attentionId: uid,
          summary: clean(
            ready && push && ["unknown", "rejected"].includes(push.state)
              ? push.summary
              : ready && !verified
                ? "Local result lacks a matching review or check. Follow up to verify or close it."
                : ready
                  ? "Local result ready. " +
                    String(
                      m.workgraph_last_verdict || "Inspect before delivery.",
                    )
                  : github &&
                      !this.reviewSession &&
                      (kind === "review-ready" || kind === "delivered")
                    ? github +
                      (outdated && pullRequest?.state === "OPEN"
                        ? " · Review again."
                        : "")
                    : (outdated ? "Review outdated. " : "") +
                      (this.reviewSession && kind === "review-ready"
                        ? "Type a suggestion to ask Pi about these findings."
                        : decision?.question || nextStep(i, time)),
            20000,
          ),
          decisionId: kind === "decision" ? decision?.id : undefined,
          planId: plan?.id,
        }
      : undefined;
    const worker = executionForIssue(run, i);
    const activeId = m.workgraph_active_execution_id;
    // During independent review the persisted active id still belongs
    // to the author. Only show the reviewer for this run and lease.
    const prReview = reviewInFlight(i);
    const judging = !prReview && phase === "reviewing";
    const currentId = prReview
      ? m.workgraphd_review_attempt
      : judging
        ? worker?.executionId
        : activeId || worker?.executionId;
    let current =
      currentId || (judging && m.workgraph_workflow_run_id)
        ? this.journal.executions(p, id).find((e) => {
            if (prReview) return e.executionId === currentId;
            if (e.runId !== m.workgraph_workflow_run_id) return false;
            if (!judging) return e.executionId === currentId;
            if (e.role !== "reviewer") return false;
            if (
              m.lease_epoch &&
              e.leaseEpoch &&
              Number(m.lease_epoch) !== e.leaseEpoch
            )
              return false;
            if (currentId) return e.executionId === currentId;
            return !m.lease_epoch || !!e.leaseEpoch;
          })
        : undefined;
    if (
      worker &&
      current &&
      worker.executionId === current.executionId &&
      !settled.has(current.state)
    )
      current = {
        ...current,
        state: executionView(worker, time, {
          active: true,
          coordinator: run,
          expiresAt: i.lease?.expiresAt,
        }).state,
        queuePosition: worker.queuePosition,
      };
    if (
      !current &&
      ["working", "reviewing"].includes(column) &&
      m.workgraph_workflow_run_id &&
      currentId
    ) {
      current = {
        runId: m.workgraph_workflow_run_id,
        executionId: currentId,
        traceId: hash(p, id, m.workgraph_workflow_run_id, currentId),
        role: worker?.role || "worker",
        state: "unknown",
        coverage: "unavailable",
        coverageReason: "No observer for this execution",
      };
    }
    return {
      target: { projectId: p, issueId: id, version },
      title: clean(i.title),
      ...(push
        ? {
            pushStatus:
              push.state === "pending"
                ? "Pushing verified change…"
                : push.summary,
          }
        : {}),
      status: i.status,
      phase,
      displayState: ready
        ? verified
          ? "ready"
          : "escalated"
        : column === "draft"
          ? "paused"
          : column,
      actions:
        this.active && !stale
          ? actions(i, plan).filter(
              (action) =>
                (action !== "merge" || !outdated) &&
                (action !== "deliver" || (verified && this.repos.has(p))) &&
                (!this.reviewSession ||
                  ((action === "review" ||
                    (action === "review-again" && !reviewInFlight(i)) ||
                    (action === "merge" &&
                      this.reviewSession.allowMerge &&
                      pullRequest?.headSha === this.reviewSession.headSha)) &&
                    !outdated &&
                    ref?.url === this.reviewSession.url)),
            )
          : [],
      attention,
      pullRequest,
      current,
      unconfirmedHalt: haltUnconfirmed(i) || undefined,
      leaseExpiresAt: i.lease?.expiresAt || undefined,
    };
  }
  snapshot(all = false) {
    const time = Date.now();
    const work = collectWork(
      {
        projects: this.store.summaries(),
        issuesFor: (p) => this.store.issuesCached(p),
        runFor: this.status,
      },
      time,
    );
    const notices: {
      kind: string;
      noticeId: string;
      summary: string;
      projectId?: string;
      toolCallId?: string;
      canReconcile?: boolean;
    }[] = [];
    const projects = repoRuns(work, time).map((repo) => {
      const { project, run } = repo,
        p = project.id;
      const notify = (kind: string, summary: string, toolCallId?: string) =>
        notices.push({
          projectId: p,
          kind,
          noticeId: hash(this.hostId, p, kind, run.startedAt, toolCallId),
          summary: clean(summary),
          toolCallId,
        });
      if (project.error)
        notify(
          "stale-store",
          "Store unavailable. Displaying the last known state.",
        );
      for (const q of repo.inputs)
        notify(
          "coordinator-input",
          q.questions.map((x) => x.question).join(" ") ||
            "Coordinator waiting for input",
          q.toolCallId,
        );
      if (
        run.state === "failed-to-start" ||
        (run.state === "exited" && run.exitCode !== 0)
      )
        notify("coordinator-failed", run.error || "Coordinator stopped");
      else if (this.active && !run.autoPaused && needsLaunch(repo))
        notify(
          "launch-needed",
          run.autoPaused ? "Manually stopped" : "Coordinator down",
        );
      return this.project(p, run);
    });
    if (this.journal.degraded)
      notices.push({
        kind: "history-degraded",
        noticeId: "history",
        summary: "History is incomplete. Inspect the observer.",
      });
    const runs = new Map(work.runs.map((r) => [r.projectId, r]));
    const stale = new Set(
      projects.filter((r) => r.stale).map((r) => r.projectId),
    );
    const unknown = this.journal.unknown();
    const cards = work.issues.map((i) =>
      this.card(
        i.projectId,
        i,
        runs.get(i.projectId),
        time,
        stale.has(i.projectId),
      ),
    );
    for (const u of unknown) {
      const noticeId = String(u.id);
      const entry = this.journal.receipt(noticeId)!;
      const match = mergeBinding(entry.body, entry.scope, cards);
      notices.push({
        kind: "uncertain-effect",
        noticeId,
        canReconcile: !!match && this.active && !this.reviewSession,
        projectId: match?.projectId,
        summary: clean(
          (match
            ? match.url
                .replace("https://github.com/", "")
                .replace("/pull/", "#") +
              " · " +
              match.headSha.slice(0, 8) +
              " · "
            : "") + entry.body.summary,
          512,
        ),
      });
    }
    const repoIssues = cards.filter(
      (i) => all || i.displayState !== "done" || i.attention,
    );
    const issues = [...repoIssues, ...(this.tasks?.cards(all) ?? [])];
    const rank = (i: (typeof issues)[number]) =>
      i.attention?.kind === "decision"
        ? 0
        : i.attention
          ? 1
          : i.displayState === "done"
            ? 3
            : 2;
    issues.sort((a, b) => rank(a) - rank(b));
    return {
      hostId: this.hostId,
      instanceId: this.instanceId,
      asOf: new Date(time).toISOString(),
      taskCapacity: this.tasks?.capacity(),
      projects,
      issues,
      notices,
    };
  }
  history(p: string, id: string) {
    const root = this.entry(p).path;
    return buildTimeline(listComments(root, id));
  }
  deliverySource(p: string, id: string): DeliverySource {
    if (p === TASKS && this.tasks) return this.tasks.deliverySource(id);
    const issue = this.raw(p, id);
    const card = this.card(p, issue);
    if (!waitingForDelivery(issue))
      throw new HttpError(409, "No local implementation awaiting delivery.");
    const cwd = this.entry(p).path;
    return {
      issue,
      target: card.target,
      cwd,
      source: cwd,
      repo: this.repos.get(p),
    };
  }
  async detail(p: string, id: string) {
    const root = this.entry(p).path,
      i = this.raw(p, id);
    // A coordinator can commit between Inbox polls. A caller that just saw
    // the new result must see the same actions in its next Inbox lookup.
    this.store.poll(p);
    const issue = this.card(p, i, undefined, Date.now(), this.project(p).stale);
    const events = this.history(p, id);
    const note = latestReviewNote(root, id),
      review = note
        ? clean(note.kind === "result" ? note.findings : note.reason, 64000)
        : undefined;
    const plan = planAt(root, id)?.text;
    const artifacts: object[] = [];
    const add = (
      kind: string,
      label: string,
      key: string,
      read: () => Promise<string>,
      revision?: string,
    ) => {
      const artifact = {
        artifactId: hash(p, id, kind, key),
        kind,
        label,
        revision,
      };
      artifacts.push(artifact);
      this.artifacts.set(artifact.artifactId, async () => {
        const t = await read();
        return {
          artifact,
          text: clean(t, 1048576),
          truncated: t.length > 1048576,
        };
      });
      if (this.artifacts.size > 4096)
        this.artifacts.delete(this.artifacts.keys().next().value!);
    };
    if (plan) add("plan", "Plan", hash(plan), async () => plan);
    if (review)
      add(
        "review",
        "Review",
        hash(review),
        async () => review,
        issue.pullRequest?.headSha,
      );
    if (issue.pullRequest) {
      const url = issue.pullRequest.url;
      add(
        "patch",
        "Current PR diff",
        url,
        async () =>
          (
            await exec("gh", ["pr", "diff", url, "--color", "never"], {
              cwd: root,
              timeout: 25000,
              maxBuffer: 5_000_000,
            })
          ).stdout,
      );
    }
    for (const e of events) {
      if (e.proof)
        add("proof", e.label, String(e.id), async () =>
          JSON.stringify(e.proof, null, 2),
        );
      if (e.role === "planner" && e.id)
        e.artifacts?.forEach((_, n) =>
          add(
            "plan",
            "Planner artifact",
            e.id + "/" + n,
            async () => (await readPlanArtifact(root, events, e.id!, n)).text,
          ),
        );
      if (
        e.workflowRunId &&
        e.executionId &&
        Number.isFinite(Date.parse(e.at))
      ) {
        const key = {
          projectId: p,
          issueId: id,
          runId: e.workflowRunId,
          executionId: e.executionId,
          role: e.role || "worker",
        };
        this.journal.observe(() =>
          this.journal.append(
            key,
            {
              at: e.at,
              kind: "lifecycle",
              summary: e.label + " " + (e.detail || ""),
            },
            e.label === "run-completed"
              ? "finished"
              : i.status === "closed" &&
                  i.metadata.workgraph_active_execution_id !== e.executionId
                ? "finished"
                : undefined,
            "audit-" + hash(e.id, e.at, e.label),
          ),
        );
      }
    }
    const executions = this.journal.executions(p, id);
    const completed = events.findLast(
      (e) =>
        e.kind === "lease" &&
        e.label === "run-completed" &&
        e.executionId &&
        e.executionId === i.metadata.workgraph_active_execution_id &&
        e.workflowRunId &&
        e.workflowRunId === i.metadata.workgraph_workflow_run_id,
    );
    const trace =
      completed &&
      executions.find(
        (r) =>
          r.executionId === completed.executionId &&
          r.runId === completed.workflowRunId,
      );
    const includeReports =
      !this.reviewSession && !this.journal.metadataOnly.has(p);
    const visible =
      includeReports &&
      trace &&
      trace.coverage !== "expired" &&
      !pendingDecision(i);
    const result =
      visible && completed ? await workerReport(root, completed) : undefined;
    // A check can fail after the implementation itself succeeded. Surface
    // the saved error from that attempt, never a previous failure's log.
    const check =
      visible && completed && i.phase === "escalated"
        ? events
            .slice(events.indexOf(completed) + 1)
            .findLast(
              (e) =>
                e.workflowRunId === completed.workflowRunId &&
                e.proof?.record === "receipt",
            )?.proof
        : undefined;
    const failedCheckOutput =
      check?.record === "receipt" && !check.passed && check.logTail
        ? clean(
            [check.command, check.logTail].filter(Boolean).join("\n"),
            65536,
          )
        : undefined;
    const verdict =
      includeReports && issue.attention?.kind === "verified"
        ? acceptedReview(i, events)
        : undefined;
    return {
      issue,
      result,
      resultTraceId: result ? trace.traceId : undefined,
      failedCheckOutput,
      description: clean(
        i.description || "",
        i.metadata[SOURCE_KEY] === "slack" ? i.description?.length : 100000,
      ),
      acceptanceCriteria: clean(i.acceptance || "", 20000),
      plan,
      planning: planningFor(i),
      review:
        review ??
        (waitingForDelivery(i)
          ? (verdict ?? clean(String(i.metadata.workgraph_last_verdict || "")))
          : undefined),
      workspace:
        typeof i.metadata.workgraph_workspace_path === "string"
          ? clean(i.metadata.workgraph_workspace_path)
          : undefined,
      artifacts,
      executions,
    };
  }
  async targets(q: {
    url?: string;
    projectId?: string;
    branch?: string;
    headRepository?: string;
  }) {
    const ref = q.url && parsePullRequestUrl(q.url);
    if (
      q.url
        ? !ref || ref.url !== q.url || q.headRepository || q.branch
        : !q.headRepository ||
          !q.branch ||
          !/^[\w.-]+\/[\w.-]+$/.test(q.headRepository) ||
          q.branch.startsWith("-")
    )
      throw new HttpError(
        400,
        "Provide an exact PR URL or headRepository and branch",
      );
    const results = [];
    const base = ref ? ref.repository : q.headRepository!;
    if (
      this.tasks &&
      !q.projectId &&
      ![...this.repos.values()].some(
        (repo) => repo.toLowerCase() === base.toLowerCase(),
      ) &&
      (ref || namedReviewWorkspace(base))
    ) {
      const pulls = await openPulls(
        process.env.WORKGRAPHD_STATE_DIR!,
        base,
        q.url,
        q.branch,
      );
      for (const pr of pulls) {
        if (!ref && pr.headRepository.toLowerCase() !== base.toLowerCase())
          continue;
        const plan = reviewPlan(this.registry, pr.url);
        if (!ref && !plan.paths.length) continue;
        results.push({
          projectId: TASKS,
          url: pr.url,
          headSha: pr.headSha,
          ...(plan.paths.length
            ? { workspaceVersion: plan.workspaceVersion }
            : {}),
        });
      }
    }
    for (const [p, repo] of this.repos) {
      if (
        (q.projectId && p !== q.projectId) ||
        (ref && ref.repository.toLowerCase() !== repo.toLowerCase())
      )
        continue;
      if (
        !ref &&
        !q.projectId &&
        repo.split("/")[1]?.toLowerCase() !==
          q.headRepository!.split("/")[1]?.toLowerCase()
      )
        continue;
      const entry = this.entry(p);
      if (repository(entry.path)?.toLowerCase() !== repo.toLowerCase())
        throw new HttpError(409, "Registered repository changed");
      for (const pr of await openPulls(entry.path, repo, q.url, q.branch)) {
        if (
          !ref &&
          pr.headRepository.toLowerCase() !== q.headRepository!.toLowerCase()
        )
          continue;
        const found = this.store
          .issuesCached(p)
          .filter(
            (i) =>
              issuePullRequest(i)?.url.toLowerCase() === pr.url.toLowerCase(),
          );
        const row = { projectId: p, url: pr.url, headSha: pr.headSha };
        if (!found.length) results.push(row);
        for (const i of found)
          results.push({
            ...row,
            target: this.card(p, this.raw(p, i.id)).target,
          });
      }
    }
    return results;
  }
}
