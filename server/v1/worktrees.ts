import { haltUnconfirmed, isHalted } from "../../shared/control.ts";
import { pendingDecision } from "../../shared/decision.ts";
import { finalizationReceipt } from "../../shared/finalization.ts";
import {
  issuePullRequestStatus,
  parsePullRequestUrl,
  parsePullRequestStatus,
} from "../../shared/pullRequest.ts";
import { reviewInFlight } from "../../shared/review.ts";
import type { Issue, PullRequestStatus } from "../../shared/types.ts";
import { withIssueControl } from "../issueControl.ts";
import {
  retireWorktree,
  type CleanupResult,
  type RetainedWorktree,
} from "../retainedWorktree.ts";
import { repository } from "./projects.ts";
import { TASKS } from "./taskPlan.ts";
import type { View } from "./view.ts";

type Source = {
  root: string;
  source: string;
  issue: Issue;
  published?: { url: string; commit: string };
};

/** Source links can point to someone else's PR. Require the delivery from
 * this implementation, the same accepted tree and an observed merge. */
export function mergedWorktree(
  { root, source, issue: i, published }: Source,
  observed?: PullRequestStatus,
): RetainedWorktree | undefined {
  const m = i.metadata;
  const runId = m.workgraph_workspace_run_id || m.workgraph_workflow_run_id;
  const checkout = m.workgraph_workspace_path;
  const base = m.workgraph_base_commit;
  const tree = m.workgraph_accepted_tree;
  if (
    i.status !== "closed" ||
    i.phase !== "accepted" ||
    reviewInFlight(i) ||
    isHalted(i) ||
    haltUnconfirmed(i) ||
    pendingDecision(i) ||
    (i.lease &&
      (i.lease.live || !Number.isFinite(Date.parse(i.lease.expiresAt)))) ||
    m.workgraph_outcome_status === "pending" ||
    typeof runId !== "string" ||
    typeof checkout !== "string" ||
    !checkout ||
    typeof base !== "string" ||
    typeof tree !== "string" ||
    tree !== m.workgraph_result_tree
  )
    return;
  const final = finalizationReceipt(m);
  const delivered =
    published ??
    (m.workgraph_delivery === "published"
      ? { url: m.workgraphd_delivery_url, commit: m.workgraphd_delivery_commit }
      : !m.workgraph_delivery && m.workgraph_finalization_status === "success"
        ? { url: final.prUrl, commit: final.commit }
        : undefined);
  if (
    !delivered ||
    typeof delivered.url !== "string" ||
    typeof delivered.commit !== "string"
  )
    return;
  const ref = parsePullRequestUrl(delivered.url);
  const status = parsePullRequestStatus(observed);
  if (
    !ref ||
    status?.state !== "MERGED" ||
    ref.url.toLowerCase() !== status.url.toLowerCase() ||
    (status.githubHead && status.githubHead !== delivered.commit) ||
    repository(source)?.toLowerCase() !== ref.repository.toLowerCase()
  )
    return;
  return {
    root,
    issueId: i.id,
    runId,
    checkout,
    base,
    tree,
    commit: delivered.commit,
    url: ref.url,
    resultCommit:
      typeof m.workgraph_result_commit === "string"
        ? m.workgraph_result_commit
        : undefined,
  };
}

// Run outside the poller's HTTP path. Coalesce events, serialize Git work,
// and share command locks with follow-up, unsubscribe and task submission.
export class Worktrees {
  private requested = new Set<string>();
  private reports = new Map<string, { path: string; result: CleanupResult }>();
  private job?: Promise<void>;
  private stopping = false;
  constructor(
    private view: View,
    private changed: () => void,
  ) {}

  evaluate(p: string) {
    if (this.stopping || !this.view.active || this.view.reviewSession) return;
    this.requested.add(p);
    this.job ??= Promise.resolve().then(() => this.drain());
  }
  stop() {
    this.stopping = true;
    this.requested.clear();
    return this.job;
  }
  async idle() {
    while (this.job) await this.job;
  }
  detail(p: string, id: string, workspace?: string) {
    const report = this.reports.get(p + "/" + id);
    if (!report || report.path !== workspace) return {};
    return {
      worktreeCleanup: report.result,
      ...(report.result.state !== "kept" ? { workspace: undefined } : {}),
    };
  }
  private target(p: string, id: string) {
    if (this.stopping) return;
    if (p === TASKS && this.view.tasks) {
      const task = this.view.tasks.worktreeSource(id);
      return (
        task && mergedWorktree(task, this.view.cache.get(task.published.url))
      );
    }
    const entry = this.view.registry.get(p);
    if (
      !entry ||
      this.view.project(p).stale ||
      this.view
        .status(p)
        .executions?.some(
          (e) =>
            e.issueId === id &&
            !["succeeded", "finished", "failed", "interrupted"].includes(
              e.state,
            ),
        )
    )
      return;
    const issue = this.view.raw(p, id);
    return mergedWorktree(
      { issue, root: entry.path, source: entry.path },
      issuePullRequestStatus(issue) ?? undefined,
    );
  }
  private async check(p: string, id: string) {
    const key = p + "/" + id;
    const target = this.target(p, id);
    if (!target) {
      this.reports.delete(key);
      return;
    }
    const current = () =>
      JSON.stringify(this.target(p, id)) === JSON.stringify(target);
    const result = await retireWorktree(target, current);
    if (this.stopping || !current()) return;
    const next = { path: target.checkout, result };
    if (JSON.stringify(this.reports.get(key)) !== JSON.stringify(next)) {
      this.reports.set(key, next);
      this.changed();
    }
  }
  private async drain() {
    try {
      for (const p of this.requested) {
        this.requested.delete(p);
        const ids =
          p === TASKS && this.view.tasks
            ? this.view.tasks.mergedWorktrees()
            : this.view.store
                .issuesCached(p)
                .filter(
                  (i) =>
                    i.metadata.workgraph_workspace_path &&
                    issuePullRequestStatus(i)?.state === "MERGED",
                )
                .map((i) => i.id);
        for (const id of ids) {
          if (this.stopping) return;
          try {
            await withIssueControl("workgraphd", p, async () => {
              const entry = this.view.registry.get(p);
              if (entry)
                return withIssueControl(entry.path, id, () =>
                  this.check(p, id),
                );
              if (p === TASKS) await this.check(p, id);
            });
          } catch {
            // An unavailable store, stale registration or task stays put.
            this.reports.delete(p + "/" + id);
          }
        }
      }
    } catch {
      console.error("[workgraphd] Could not inspect retained worktrees.");
    } finally {
      this.job = undefined;
    }
  }
}
