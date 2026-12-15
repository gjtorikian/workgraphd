import type { Issue } from "../../shared/types.ts";
import { listComments, type StoreComment } from "../store.ts";
import { skipsPlan } from "../triage.ts";
import { clean, now, type Journal } from "./journal.ts";
import { TASKS } from "./taskPlan.ts";
import type { View } from "./view.ts";

interface Sample {
  run: string;
  implementation: boolean;
  planned: boolean;
  shortcut: boolean;
  implementer?: string;
  reviewer?: string;
  first?: "pass" | "reject";
  revisions: Set<string>;
  failures: Set<string>;
  decisions: Set<string>;
  interventions: Set<string>;
  evidence: Set<string>;
  accepted: boolean;
  escalated: boolean;
  outcome?: string;
}
function model(value: unknown) {
  if (typeof value === "string" && value.trim())
    return clean(value, 200).replace(/\s+/g, " ");
}
function sample(run: string): Sample {
  return {
    run,
    implementation: false,
    planned: false,
    shortcut: false,
    accepted: false,
    escalated: false,
    revisions: new Set(),
    failures: new Set(),
    decisions: new Set(),
    interventions: new Set(),
    evidence: new Set(),
  };
}

// Aggregate audit records by workflow, not by issue or number of times an
// operator opened a trace. PR review notes and base checks are separate data.
export function audit(issue: Issue, comments: StoreComment[]) {
  const byRun = new Map<string, Sample>();
  let last: Sample | undefined;
  let reviewCount = 0,
    reviewFailures = 0,
    followUps = 0;
  let route: string | undefined;
  for (const c of comments) {
    const m =
      /^(workgraph-(?:lease|plan|proof|verdict|outcome)|pwui-review) ([\w-]+) (\{[\s\S]*\})$/.exec(
        c.text.trim(),
      );
    if (!m) continue;
    let data;
    try {
      data = JSON.parse(m[3]!);
    } catch {
      continue;
    }
    const action = m[1] + " " + m[2];
    if (action === "pwui-review result") {
      reviewCount++;
      continue;
    }
    if (action === "pwui-review failed") {
      reviewFailures++;
      continue;
    }
    if (action === "workgraph-lease approve") route = data.workflowClass;
    const run = typeof data.workflowRunId === "string" && data.workflowRunId;
    if (action === "workgraph-lease follow-up") followUps++;
    // Older decision replies and plan approvals did not carry the run ID.
    if (
      [
        "workgraph-lease decision-provided",
        "workgraph-lease plan-approved",
        "workgraph-lease plan-rejected",
        "workgraph-lease follow-up",
      ].includes(action)
    ) {
      const s = run ? byRun.get(run) : last;
      s?.interventions.add(data.decisionId || c.id);
    }
    if (!run) continue;
    let s = byRun.get(run);
    if (!s) {
      s = sample(run);
      // One System One prediction per original intake. A later human
      // follow-up reuses the class and does not count as another prediction.
      s.shortcut =
        !byRun.size &&
        (route ?? issue.workflowClass) === "reviewed" &&
        issue.metadata.pwui_triage === "low" &&
        typeof issue.metadata.pwui_triage_low === "number" &&
        skipsPlan(issue.metadata.pwui_triage_low);
      byRun.set(run, s);
    }
    if (
      action !== "workgraph-outcome outcome" &&
      action !== "workgraph-lease outcome-recorded"
    )
      last = s;
    const id =
      (typeof data.executionId === "string" && data.executionId) || c.id;
    switch (action) {
      case "workgraph-lease run-completed":
        if (
          ["implementer", "planner", "revision", "reviewer"].includes(data.role)
        ) {
          s.implementation = true;
          s.evidence.add(id);
        }
        if (data.role === "implementer")
          s.implementer ??= model(data.provenance?.model);
        if (data.role === "revision") s.revisions.add(id);
        if (data.role === "planner") s.planned = true;
        break;
      case "workgraph-plan plan":
        s.implementation = s.planned = true;
        s.evidence.add(id);
        break;
      case "workgraph-proof receipt":
        if (data.passed === false)
          s.failures.add(
            JSON.stringify([
              data.attempt,
              data.tree,
              data.commandDigest,
              data.endedAt ?? c.id,
            ]),
          );
        break;
      case "workgraph-verdict verdict": {
        s.implementation = true;
        s.evidence.add(id);
        // A single missing first verdict makes first-pass unknown.
        if (s.evidence.size && s.first === undefined && !s.reviewer) {
          const outcome = /^(pass|reject)\b/i
            .exec(String(data.outcome ?? data.summary ?? ""))?.[1]
            ?.toLowerCase();
          if (
            (data.attempt == null || data.attempt === 1) &&
            (outcome === "pass" || outcome === "reject")
          )
            s.first = outcome;
          s.reviewer = model(data.reviewerProvenance?.model) || "unknown";
        }
        break;
      }
      case "workgraph-lease decision-needed":
        s.decisions.add(data.decisionId || c.id);
        break;
      case "workgraph-lease escalated":
        s.escalated = true;
        break;
      case "workgraph-proof stamp":
      case "workgraph-lease judgment-closed":
        s.accepted = true;
        break;
      case "workgraph-outcome outcome":
        s.outcome = data.outcome;
        break;
    }
  }
  const runs = [...byRun.values()].filter((s) => s.implementation);
  return { runs, reviewCount, reviewFailures, followUps };
}

export function evidence(v: View, p: string, i: string) {
  if (p === TASKS && v.tasks) return v.tasks.auditSource(i);
  const issue = v.store.issuesCached(p).find((row) => row.id === i);
  if (!issue) return;
  return { issue, comments: listComments(v.entry(p).path, i) };
}

export function spend(j: Journal, after = 0, since = "") {
  const row = j.db
    .prepare(
      "SELECT max(seq) AS seq, sum(usd) AS usd, sum(tokens) AS tokens, count(usd) AS priced, count(*) AS n FROM model_usage WHERE seq>? AND at>=?",
    )
    .get(after, since)!;
  return {
    through: Number(row.seq ?? after),
    usd: row.usd === null ? null : Number(row.usd),
    tokens: row.tokens === null ? null : Number(row.tokens),
    priced: Number(row.priced),
    unpriced: Number(row.n) - Number(row.priced),
  };
}

type Pair = {
  implementer: string;
  reviewer: string;
  reviewed: number;
  firstPass: number;
  revisions: number;
};
export function quality(v: View) {
  const snapshot = v.snapshot(true);
  const stale = new Set(
    snapshot.projects.filter((p) => p.stale).map((p) => p.projectId),
  );
  const pairs = new Map<string, Pair>();
  const merged = new Map<
    string,
    { usd: number; priced: boolean; partial: boolean }
  >();
  const reviews = v.tasks?.patchReviews() ?? { completed: 0, failed: 0 };
  const totals = {
    workflows: 0,
    reviewed: 0,
    firstPass: 0,
    revisions: 0,
    planned: 0,
    verificationFailures: 0,
    asked: 0,
    intervened: 0,
    followUps: 0,
    clean: 0,
    neededFixes: 0,
  };
  const shortcuts = {
    evaluated: 0,
    flagged: 0,
    pending: 0,
    examples: [] as { projectId: string; issueId: string; reasons: string[] }[],
  };
  let unavailable = 0;
  for (const card of snapshot.issues) {
    const { projectId: p, issueId: i } = card.target;
    if (stale.has(p)) continue;
    try {
      const source = evidence(v, p, i);
      if (!source) continue;
      const { runs, reviewCount, reviewFailures, followUps } = audit(
        source.issue,
        source.comments,
      );
      reviews.completed += reviewCount;
      reviews.failed += reviewFailures;
      totals.followUps += followUps;
      const costs = v.journal.db
        .prepare(
          "SELECT trace, run, sum(usd) AS usd, count(*)-count(usd) AS missing FROM model_usage WHERE p=? AND i=? GROUP BY trace, run",
        )
        .all(p, i);
      for (const s of runs) {
        totals.workflows++;
        if (s.planned) totals.planned++;
        totals.verificationFailures += s.failures.size;
        totals.revisions += s.revisions.size;
        if (s.decisions.size) totals.asked++;
        if (s.interventions.size) totals.intervened++;
        if (s.outcome === "clean") totals.clean++;
        if (s.outcome === "needed_fixes") totals.neededFixes++;
        if (s.first) {
          totals.reviewed++;
          if (s.first === "pass") totals.firstPass++;
          const implementer = s.implementer ?? "unknown",
            reviewer = s.reviewer ?? "unknown";
          const id = JSON.stringify([implementer, reviewer]);
          const pair = pairs.get(id) ?? {
            implementer,
            reviewer,
            reviewed: 0,
            firstPass: 0,
            revisions: 0,
          };
          pair.reviewed++;
          if (s.first === "pass") pair.firstPass++;
          pair.revisions += s.revisions.size;
          pairs.set(id, pair);
        }
        if (s.shortcut && !s.planned) {
          const reasons = [
            ...(s.first === "reject" ? ["first review rejected"] : []),
            ...(s.revisions.size ? ["revision"] : []),
            ...(s.failures.size ? ["failed verification"] : []),
            ...(s.decisions.size ? ["decision"] : []),
            ...(s.escalated ? ["escalation"] : []),
            ...(s.outcome === "needed_fixes" ? ["fix after delivery"] : []),
          ];
          if (s.first || s.accepted || reasons.length) shortcuts.evaluated++;
          else shortcuts.pending++;
          if (reasons.length) {
            shortcuts.flagged++;
            if (shortcuts.examples.length < 10)
              shortcuts.examples.push({ projectId: p, issueId: i, reasons });
          }
        }
      }
      // A reviewed third-party PR can merge without us ever delivering a
      // change. Only count a recorded implementation linked to its delivery.
      if (
        card.pullRequest?.state === "MERGED" &&
        runs.some((s) => s.accepted) &&
        (source.issue.metadata.workgraphd_delivery_url ||
          source.issue.metadata.workgraph_finalization_result ||
          p === TASKS)
      ) {
        const key = card.pullRequest.url.toLowerCase();
        const cost = merged.get(key) ?? {
          usd: 0,
          priced: false,
          partial: false,
        };
        for (const s of runs) {
          const usage = costs.filter((c) => c.run === s.run);
          cost.partial ||=
            usage.length < s.evidence.size ||
            usage.some((c) => Number(c.missing) > 0);
          for (const c of usage)
            if (c.usd !== null) {
              cost.usd += Number(c.usd);
              cost.priced = true;
            }
        }
        merged.set(key, cost);
      }
    } catch {
      unavailable++;
    }
  }
  const priced = [...merged.values()].filter((c) => c.priced);
  const total = priced.reduce((n, c) => n + c.usd, 0);
  return {
    hostId: v.hostId,
    asOf: now(),
    totals,
    shortcuts,
    reviews,
    cost: spend(v.journal),
    merges: {
      changes: merged.size,
      priced: priced.length,
      partial: priced.filter((c) => c.partial).length,
      usd: priced.length ? total : null,
      meanUsd: priced.length ? total / priced.length : null,
    },
    pairs: [...pairs.values()].sort(
      (a, b) =>
        a.revisions / a.reviewed - b.revisions / b.reviewed ||
        b.reviewed - a.reviewed ||
        a.implementer.localeCompare(b.implementer) ||
        a.reviewer.localeCompare(b.reviewer),
    ),
    unavailable,
    stale: stale.size,
  };
}
