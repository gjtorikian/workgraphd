import { currentPhaseName } from "./phaseNames.ts";
import type { Issue, RunActivityEntry } from "./types.ts";

/** A renewal is not progress, and a previous attempt is not this attempt. */
export function latestIssueReport(
  activity: readonly RunActivityEntry[],
  issueId: string,
  workflowRunId: unknown,
): RunActivityEntry | undefined {
  if (typeof workflowRunId !== "string" || !workflowRunId) return undefined;
  return activity
    .filter(
      (entry) =>
        entry.issueId === issueId &&
        entry.workflowRunId === workflowRunId &&
        entry.role &&
        entry.summary.trim() &&
        Number.isFinite(Date.parse(entry.at)),
    )
    .reduce<RunActivityEntry | undefined>(
      (latest, entry) =>
        !latest || Date.parse(entry.at) >= Date.parse(latest.at)
          ? entry
          : latest,
      undefined,
    );
}

export function issueRunId(
  issue: Pick<Issue, "metadata" | "lease">,
): string | undefined {
  const id = issue.metadata.workgraph_workflow_run_id;
  return typeof id === "string" && id
    ? id
    : issue.lease?.holder.startsWith("workgraph-run/")
      ? issue.lease.holder
      : undefined;
}

export function readableTitle(title: string): {
  reference: string | null;
  title: string;
} {
  const match = title.match(
    /^((?:VULN-\d+):\s*(?:f\d+\s*)?(?:\[(?:LOW|MEDIUM|HIGH|CRITICAL)\]\s*)?)(.+)$/i,
  );
  return match?.[1] && match[2]
    ? { reference: match[1].replace(/:\s*$/, "").trim(), title: match[2] }
    : { reference: null, title };
}

export function stageLabel(phase: string | null): string {
  return (
    (
      {
        planning: "Planning",
        plan_review: "Plan review",
        implementing: "Implementing",
        revising: "Revising",
        reviewing: "Reviewing",
        verifying: "Verifying",
        accepted: "Accepted",
        escalated: "Needs attention",
        draft: "Not started",
        ready: "Ready",
      } as Record<string, string>
    )[currentPhaseName(phase ?? "")] ??
    phase ??
    "Working"
  );
}
