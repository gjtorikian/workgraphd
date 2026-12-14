/**
 * What happened to accepted work after it closed.
 *
 * pi-workgraph keeps this as an outcome record on the issue (its
 * src/outcome.ts): a comment for the trail, and a compact copy in metadata
 * (`workgraph_outcome`, for example `needed_fixes:2`). This module reads the
 * compact copy, which is all that a card needs.
 *
 * A close says that the work passed its gates. The outcome says whether the
 * gates were right.
 */
import type { Issue } from "./types.ts";

export type OutcomeKind = "clean" | "needed_fixes" | "abandoned" | "unknown";

export const OUTCOME_KINDS: readonly OutcomeKind[] = [
  "clean",
  "needed_fixes",
  "abandoned",
  "unknown",
];

/** The latest outcome, compact. A cleared key holds "". */
export const OUTCOME_KEY = "workgraph_outcome";
/** `recorded` when an outcome exists, `pending` while a step of
 * pi-workgraph's own is expected to report one. */
export const OUTCOME_STATUS_KEY = "workgraph_outcome_status";

export interface IssueOutcome {
  outcome: OutcomeKind;
  /** Only for `needed_fixes`, and only when the reporter counted. */
  fixRounds?: number;
}

/** `needed_fixes:2`, or the outcome word alone. */
export function compactOutcome(outcome: IssueOutcome): string {
  return outcome.outcome === "needed_fixes" && outcome.fixRounds !== undefined
    ? `${outcome.outcome}:${outcome.fixRounds}`
    : outcome.outcome;
}

/** The reverse of {@link compactOutcome}. Null for anything else. */
export function parseCompactOutcome(raw: unknown): IssueOutcome | null {
  if (typeof raw !== "string") return null;
  const [word, rounds, ...rest] = raw.trim().split(":");
  const outcome = OUTCOME_KINDS.find((kind) => kind === word);
  if (!outcome || rest.length > 0) return null;
  if (rounds === undefined) return { outcome };
  const fixRounds = Number(rounds);
  if (
    outcome !== "needed_fixes" ||
    !/^\d+$/.test(rounds) ||
    !Number.isSafeInteger(fixRounds)
  )
    return null;
  return { outcome, fixRounds };
}

/**
 * The outcome recorded for an issue's close, or null.
 *
 * Only a closed issue has one. The metadata does not say which close it
 * grades, so an issue that runs again must not show the outcome of the close
 * before; a follow-up clears the keys (server/issueControl.ts).
 */
export function issueOutcome(
  issue: Pick<Issue, "status" | "metadata">,
): IssueOutcome | null {
  if (issue.status !== "closed") return null;
  if (issue.metadata[OUTCOME_STATUS_KEY] !== "recorded") return null;
  return parseCompactOutcome(issue.metadata[OUTCOME_KEY]);
}

/** The outcome in the words of a card. */
export function outcomeLabel(outcome: IssueOutcome): string {
  switch (outcome.outcome) {
    case "clean":
      return "Needed nothing";
    case "needed_fixes": {
      const rounds = outcome.fixRounds;
      if (rounds === undefined) return "Needed fixes";
      return `Needed fixes · ${rounds} ${rounds === 1 ? "round" : "rounds"}`;
    }
    case "abandoned":
      return "Abandoned";
    case "unknown":
      return "Outcome not known";
  }
}

export interface OutcomeTally {
  /** Issues with an outcome that says something: not `unknown`. */
  graded: number;
  clean: number;
  neededFixes: number;
  abandoned: number;
  /** Issues with no outcome, or with `unknown`. Never counted as clean. */
  ungraded: number;
}

export function tallyOutcomes(
  issues: readonly Pick<Issue, "status" | "metadata">[],
): OutcomeTally {
  const tally: OutcomeTally = {
    graded: 0,
    clean: 0,
    neededFixes: 0,
    abandoned: 0,
    ungraded: 0,
  };
  for (const issue of issues) {
    const outcome = issueOutcome(issue)?.outcome;
    if (outcome === "clean") tally.clean += 1;
    else if (outcome === "needed_fixes") tally.neededFixes += 1;
    else if (outcome === "abandoned") tally.abandoned += 1;
    else {
      tally.ungraded += 1;
      continue;
    }
    tally.graded += 1;
  }
  return tally;
}

/**
 * The tally in one line, or null when no issue has an outcome. It gives
 * counts and no percentage: a rate over a few issues reads as more than it
 * is (pi-workgraph's scorecard has the same rule).
 */
export function tallyLine(tally: OutcomeTally): string | null {
  if (tally.graded === 0) return null;
  const parts = [`${tally.clean} of ${tally.graded} needed nothing`];
  if (tally.neededFixes > 0) parts.push(`${tally.neededFixes} needed fixes`);
  if (tally.abandoned > 0) parts.push(`${tally.abandoned} abandoned`);
  if (tally.ungraded > 0) parts.push(`${tally.ungraded} not graded`);
  return parts.join(" · ");
}
