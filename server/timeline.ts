/**
 * The control-plane trail for one issue: its comments in the work store,
 * parsed into typed `TimelineEvent`s.
 *
 * pi-workgraph writes its audit trail as issue comments under three prefixes,
 * all shaped `<prefix> <kind> <json>`:
 *
 *   workgraph-lease <kind> {...}    src/audit.ts    — lease + lifecycle events
 *   workgraph-verdict verdict {...} src/verdict.ts  — judgment outcomes
 *   workgraph-plan plan {...}       src/plan.ts     — planner output
 *   workgraph-proof <record> {...}  src/proof.ts    — gate results, check runs
 *
 * and one record of what happened to the work after it closed:
 *
 *   workgraph-outcome outcome {...} src/outcome.ts  — clean, needed fixes, ...
 *
 * This UI adds one of its own, for the Review PR step (server/reviewer.ts):
 *
 *   pwui-review result {...}        the findings of a pull request review
 *   pwui-review failed {...}        why a review did not finish
 *   pwui-review merged {...}        a person pressed Merge on the card
 *
 * Everything else is a human comment. Nothing here throws: a trail that
 * cannot be parsed still renders, because a half-readable history beats an
 * error page when someone is trying to understand what an agent did.
 *
 * Comments arrive as `{ id, issue_id, author?, text, created_at }`, oldest
 * first; `author` is absent when the writer named none. Payload notes:
 *  - Verdict payloads have NO `outcome` field, contrary to the brief. The real
 *    signal is `summary`, which `verdictSummary()` formats as
 *    `"<pass|reject> blocking=N advisory=M: <criterion>"`. The label is read
 *    from `outcome` when a future version adds one, else from that prefix.
 *  - claim/renew payloads spell the expiry `expires`, NOT `expiresAt`.
 */
import { createHash } from "node:crypto";
import { codeSpan } from "../shared/markdown.ts";
import {
  compactOutcome,
  OUTCOME_KINDS,
  type IssueOutcome,
} from "../shared/outcome.ts";
import { currentPhaseName } from "../shared/phaseNames.ts";
import { REVIEW_PREFIX } from "../shared/review.ts";
import type {
  ProofRecord,
  RecordedPlan,
  TimelineEvent,
} from "../shared/types.ts";
import type { StoreComment } from "./store.ts";

/** A comment as read from the store — or anything shaped like one. Nothing
 * here trusts it, so every field is optional and untyped. */
export type RawComment = { [K in keyof StoreComment]?: unknown };

const LEASE_PREFIX = "workgraph-lease";
const VERDICT_PREFIX = "workgraph-verdict";
const PLAN_PREFIX = "workgraph-plan";
const PROOF_PREFIX = "workgraph-proof";
const OUTCOME_PREFIX = "workgraph-outcome";

const MAX_DETAIL_CHARS = 400;
/** The start of an agent's report. pi-workgraph keeps about 500 characters. */
const MAX_REPORT_CHARS = 2_000;
/** A receipt holds the last 400 characters of the log. Show the end of them. */
const MAX_LOG_TAIL_LINES = 12;
/** A review's findings are the event; they are shown whole. */
const MAX_REVIEW_CHARS = 64_000;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** `<prefix> <kind> <rest>` — rest is usually JSON but is not required to be. */
function splitPrefixed(
  text: string,
  prefix: string,
): { kind: string; rest: string } | null {
  if (!text.startsWith(`${prefix} `)) return null;
  const remainder = text.slice(prefix.length + 1).trimStart();
  const space = remainder.search(/\s/);
  if (space === -1) return { kind: remainder, rest: "" };
  return {
    kind: remainder.slice(0, space),
    rest: remainder.slice(space + 1).trim(),
  };
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function str(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function int(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : null;
}

/** What a comment's parse can use from the other comments of the trail. */
export interface TimelineContext {
  /**
   * Check commands by the sha256 of their text. A receipt names its command
   * only by that digest; the `bar-frozen` record of the run has the text.
   */
  commands?: ReadonlyMap<string, string>;
}

/** The check commands that the `bar-frozen` records of a trail name. */
function checkCommands(comments: RawComment[]): Map<string, string> {
  const commands = new Map<string, string>();
  for (const comment of comments) {
    const frozen = leaseOf(comment);
    if (frozen?.kind !== "bar-frozen") continue;
    const command = object(object(frozen.payload?.bar)?.check)?.command;
    if (typeof command !== "string" || !command) continue;
    // The digest as pi-workgraph makes it (src/check.ts commandDigest).
    commands.set(createHash("sha256").update(command).digest("hex"), command);
  }
  return commands;
}

/**
 * The end of a check's output as plain text. A receipt holds the last
 * characters of the log, with the color codes of the terminal.
 */
function logTail(log: Record<string, unknown> | null): string | null {
  const raw = typeof log?.tail === "string" ? log.tail : "";
  if (!raw.trim()) return null;
  const lines = raw
    // CSI sequences (colors, cursor moves), then the other control characters.
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .split("\n")
    .map((line) => line.trimEnd());
  // A log longer than its tail starts the tail in the middle of a line.
  const bytes = int(log?.bytes);
  const cut = bytes !== null && bytes > Buffer.byteLength(raw);
  if (cut && lines[0]!.trim()) lines[0] = `…${lines[0]}`;
  while (lines.length && !lines[0]!.trim()) lines.shift();
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return lines.slice(-MAX_LOG_TAIL_LINES).join("\n") || null;
}

/** A proof payload as Activity shows it. Null when it cannot be read. */
function proofRecord(
  kind: string,
  payload: Record<string, unknown>,
  context: TimelineContext,
): ProofRecord | null {
  if (kind === "gate") {
    const gate = str(payload.gate);
    const result = str(payload.result);
    if (!gate || !result) return null;
    return {
      record: "gate",
      gate,
      result,
      blocked: payload.blocked === true,
      wouldBlock: payload.wouldBlock === true,
      reason: str(payload.reason),
      attempt: int(payload.attempt),
    };
  }
  if (kind === "receipt" || kind === "base-receipt") {
    if (typeof payload.passed !== "boolean") return null;
    const elapsed =
      Date.parse(String(payload.endedAt)) -
      Date.parse(String(payload.startedAt));
    const digest = str(payload.commandDigest);
    return {
      record: kind,
      passed: payload.passed,
      reason: str(payload.reason),
      command: (digest ? context.commands?.get(digest) : undefined) ?? null,
      durationMs: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
      logTail: logTail(object(payload.log)),
      attempt: int(payload.attempt),
    };
  }
  if (kind === "stamp" || kind === "stamp-amended") {
    const gates: Record<string, string> = {};
    for (const [gate, result] of Object.entries(object(payload.gates) ?? {})) {
      if (typeof result === "string") gates[gate] = result;
    }
    return { record: kind, gates };
  }
  return null;
}

/** Preserve the stored plan instead of reducing it to its summary. The
 * upstream producer may already have shortened text; we cannot restore it. */
function recordedPlan(
  payload: Record<string, unknown> | null,
): RecordedPlan | undefined {
  if (!payload || !Array.isArray(payload.steps)) return undefined;
  const steps: RecordedPlan["steps"] = [];
  for (const step of payload.steps) {
    if (
      !step ||
      typeof step !== "object" ||
      typeof step.description !== "string"
    )
      continue;
    steps.push({
      description: step.description,
      targets: strings(step.targets),
      rationale: str(step.rationale),
    });
  }
  const foldedSteps =
    typeof payload.foldedSteps === "number" &&
    Number.isFinite(payload.foldedSteps)
      ? Math.max(0, payload.foldedSteps)
      : 0;
  return {
    summary: str(payload.summary),
    steps,
    risks: strings(payload.risks),
    acceptanceCriteria: str(payload.acceptanceCriteria),
    foldedSteps,
    truncated:
      foldedSteps > 0 ||
      steps.length !== payload.steps.length ||
      /\[truncated\]/i.test(JSON.stringify(payload)),
  };
}

function auditContext(
  comment: RawComment,
  raw: string,
  payload: Record<string, unknown> | null,
): Partial<TimelineEvent> {
  const context: Partial<TimelineEvent> = {
    diagnostics: truncate(raw, 64_000),
  };
  const id = str(comment.id);
  if (id) context.id = id;
  for (const key of [
    "workflowRunId",
    "executionId",
    "role",
    "outcome",
  ] as const) {
    const value = str(payload?.[key]);
    if (value) context[key] = value;
  }
  const artifacts = strings(payload?.artifacts);
  if (artifacts.length) context.artifacts = artifacts;
  return context;
}

/**
 * Fields worth showing when an event kind has no bespoke summary, most
 * informative first. `reason` leads because the events that carry one
 * (escalated, fencing-loss, executor-rejected, ...) are the ones a human is
 * usually reading the trail to understand.
 */
const GENERIC_FIELDS = [
  "reason",
  "summary",
  "holder",
  "phase",
  "workflowClass",
  "riskTier",
  "epoch",
  "attempt",
] as const;

function genericSummary(payload: Record<string, unknown>): string | null {
  const parts: string[] = [];
  for (const field of GENERIC_FIELDS) {
    const raw = str(payload[field]);
    if (raw === null) continue;
    // An entry written before a phase was renamed still names the old one.
    const value = field === "phase" ? currentPhaseName(raw) : raw;
    parts.push(
      field === "reason" || field === "summary" ? value : `${field} ${value}`,
    );
    if (parts.length === 3) break;
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Human summary per lease-event kind, using the payloads pi-workgraph writes. */
function leaseDetail(
  kind: string,
  payload: Record<string, unknown>,
): string | null {
  switch (kind) {
    case "decision-needed":
      return str(payload.question);
    case "decision-provided":
      return [str(payload.question), str(payload.instructions)]
        .filter(Boolean)
        .join("\n\nDecision: ");
    case "follow-up":
      return str(payload.instructions);
    case "halted":
      return (
        str(payload.warning) ??
        "Paused until you resume it or send a follow-up."
      );
    case "run-completed": {
      const result =
        payload.finalization && typeof payload.finalization === "object"
          ? (payload.finalization as Record<string, unknown>)
          : null;
      return (
        str(result?.summary) ??
        str(payload.reason) ??
        str(payload.error) ??
        strings(payload.evidence)[0] ??
        null
      );
    }
    case "bar-frozen": {
      const bar = object(payload.bar);
      const command = str(object(bar?.check)?.command);
      const waiver = str(bar?.checkWaiver);
      const risk = str(bar?.riskTier);
      const parts: string[] = [];
      if (command) parts.push(`Check: ${codeSpan(command)}`);
      else if (waiver) parts.push(`No check: ${waiver}`);
      else parts.push("No check");
      if (risk) parts.push(`risk ${risk}`);
      return parts.join(" · ");
    }
    case "approve": {
      const workflow = str(payload.workflowClass);
      const risk = str(payload.riskTier);
      const requested = str(payload.requestedWorkflowClass);
      const parts: string[] = [];
      if (workflow) parts.push(workflow);
      if (risk) parts.push(`risk ${risk}`);
      // The promotion rule is the surprising part of an approve — say so.
      if (requested && workflow && requested !== workflow) {
        parts.push(`promoted from ${requested}`);
      }
      return parts.length > 0 ? parts.join(", ") : null;
    }
    case "claim":
    case "reclaim": {
      const holder = str(payload.holder);
      const epoch = str(payload.epoch);
      if (holder && epoch) return `${holder} (epoch ${epoch})`;
      return holder ?? (epoch ? `epoch ${epoch}` : null);
    }
    case "renew": {
      const expires = str(payload.expires) ?? str(payload.expiresAt);
      return expires ? `until ${expires}` : (str(payload.holder) ?? null);
    }
    case "release": {
      return str(payload.holder);
    }
    default:
      return genericSummary(payload);
  }
}

/**
 * Verdict label: `outcome` if a future pi-workgraph adds one, else the
 * pass/reject word that opens `summary`, else the generic "verdict".
 */
function verdictLabel(payload: Record<string, unknown> | null): string {
  if (!payload) return "verdict";
  const outcome = str(payload.outcome);
  if (outcome) return outcome;
  const summary = str(payload.summary);
  const first = summary?.split(/\s+/)[0]?.replace(/[:.]$/, "");
  if (first === "pass" || first === "reject") return first;
  return "verdict";
}

/** How long the detail of a lease event can be. */
function detailLimit(kind: string): number {
  if (["follow-up", "decision-provided", "decision-needed"].includes(kind))
    return 40_000;
  // The report of the agent: what it did, in its own words.
  if (kind === "run-completed") return MAX_REPORT_CHARS;
  return MAX_DETAIL_CHARS;
}

/** One comment → one timeline event. Never throws. */
export function parseTimelineComment(
  comment: RawComment,
  context: TimelineContext = {},
): TimelineEvent {
  const text = typeof comment.text === "string" ? comment.text.trim() : "";
  const at = typeof comment.created_at === "string" ? comment.created_at : "";
  const actor = str(comment.author);

  const lease = splitPrefixed(text, LEASE_PREFIX);
  if (lease) {
    const payload = parseJsonObject(lease.rest);
    return {
      ...auditContext(comment, lease.rest, payload),
      at,
      kind: "lease",
      label: lease.kind || "lease",
      actor,
      // Unparseable payload falls back to the raw JSON string rather than
      // dropping the event — the trail stays complete.
      detail:
        truncate(
          (payload ? leaseDetail(lease.kind, payload) : null) ??
            lease.rest ??
            "",
          detailLimit(lease.kind),
        ) || null,
    };
  }

  const proof = splitPrefixed(text, PROOF_PREFIX);
  if (proof) {
    const payload = parseJsonObject(proof.rest);
    const record = payload ? proofRecord(proof.kind, payload, context) : null;
    // A record that cannot be read stays a comment, so its text stays visible.
    if (record)
      return {
        ...auditContext(comment, proof.rest, payload),
        at,
        kind: "proof",
        label: proof.kind,
        actor,
        detail: record.record === "gate" ? record.reason : null,
        proof: record,
      };
  }

  const verdict = splitPrefixed(text, VERDICT_PREFIX);
  if (verdict) {
    const payload = parseJsonObject(verdict.rest);
    return {
      ...auditContext(comment, verdict.rest, payload),
      at,
      kind: "verdict",
      label: verdictLabel(payload),
      actor,
      detail:
        truncate(
          (payload
            ? (str(payload.summary) ?? genericSummary(payload))
            : null) ?? verdict.rest,
          MAX_DETAIL_CHARS,
        ) || null,
    };
  }

  const plan = splitPrefixed(text, PLAN_PREFIX);
  if (plan) {
    const payload = parseJsonObject(plan.rest);
    const structured = recordedPlan(payload);
    return {
      ...auditContext(comment, plan.rest, payload),
      ...(structured ? { plan: structured } : {}),
      at,
      kind: "plan",
      label: "plan",
      actor,
      detail:
        (payload ? (str(payload.summary) ?? genericSummary(payload)) : null) ??
        (plan.rest || null),
    };
  }

  const recorded = splitPrefixed(text, OUTCOME_PREFIX);
  if (recorded) {
    const payload = parseJsonObject(recorded.rest);
    const id = str(comment.id);
    const kind = OUTCOME_KINDS.find((known) => known === payload?.outcome);
    const rounds = payload?.fixRounds;
    const outcome: IssueOutcome | null = kind
      ? {
          outcome: kind,
          ...(kind === "needed_fixes" &&
          typeof rounds === "number" &&
          Number.isSafeInteger(rounds) &&
          rounds >= 0
            ? { fixRounds: rounds }
            : {}),
        }
      : null;
    // A comment, like a review's findings: it is a result to read, and the
    // audit event beside it (`outcome-recorded`) is the bookkeeping.
    return {
      ...(id ? { id } : {}),
      at,
      kind: "comment",
      label: "outcome",
      actor: str(payload?.actor) ?? actor,
      detail:
        truncate(str(payload?.summary) ?? recorded.rest, MAX_DETAIL_CHARS) ||
        null,
      ...(outcome ? { outcome: compactOutcome(outcome) } : {}),
    };
  }

  const review = splitPrefixed(text, REVIEW_PREFIX);
  if (review) {
    const payload = parseJsonObject(review.rest);
    const failed = review.kind === "failed";
    const id = str(comment.id);
    if (review.kind === "merged")
      return {
        ...(id ? { id } : {}),
        at,
        kind: "comment",
        // GitHub can take a merge and do it later (a merge queue).
        label: payload?.merged === false ? "pr-merge-pending" : "pr-merge",
        actor,
        detail: mergeDetail(payload),
      };
    const body = failed
      ? (str(payload?.reason) ?? "The review did not finish.")
      : (str(payload?.findings) ?? review.rest);
    // A comment, not an audit event: the findings are meant to be read, and
    // comments are what Activity renders as Markdown.
    return {
      ...(id ? { id } : {}),
      at,
      kind: "comment",
      label: failed ? "pr-review-failed" : "pr-review",
      actor,
      detail: truncate(body, MAX_REVIEW_CHARS) || null,
    };
  }

  return {
    at,
    kind: "comment",
    label: "comment",
    actor,
    detail: text || null,
  };
}

/** What the Merge button did, from the record it left on the card. */
function mergeDetail(payload: Record<string, unknown> | null): string {
  const method = str(payload?.method);
  const how = method ? ` Merge method: ${method}.` : "";
  if (payload?.merged === false)
    return `GitHub took the merge and did not do it yet.${how}`;
  return `${payload?.approved === true ? "Approved and merged" : "Merged"} on GitHub.${how}`;
}

/** The phases in which a card's run is at work. */
const AT_WORK = new Set([
  "planning",
  "implementing",
  "reviewing",
  "revising",
  "verifying",
]);

/** A follow-up writes its own halt and its request in one go. */
const SAME_REQUEST_MS = 2_000;

function leaseOf(
  comment: RawComment | undefined,
): { kind: string; payload: Record<string, unknown> | null } | null {
  const text = typeof comment?.text === "string" ? comment.text.trim() : "";
  const lease = splitPrefixed(text, LEASE_PREFIX);
  return lease
    ? { kind: lease.kind, payload: parseJsonObject(lease.rest) }
    : null;
}

/**
 * True for the halt a follow-up writes for itself. A follow-up stops the
 * card before it starts the card again (server/issueControl.ts
 * followUpIssue), so each one leaves a `halted` entry. When no run was at
 * work, nothing was stopped, and "Halted by you" above the person's own
 * request says the opposite of what they did. On 2026-12-04 it made a card
 * that waited in Ready look like a card someone had halted.
 *
 * A halt that stopped a run, or that could not stop it, stays in the trail.
 */
function ownHaltOfFollowUp(
  halt: RawComment,
  next: RawComment | undefined,
): boolean {
  const halted = leaseOf(halt);
  if (halted?.kind !== "halted" || !halted.payload) return false;
  if (str(halted.payload.warning)) return false;
  const prior = str(halted.payload.priorPhase);
  if (prior && AT_WORK.has(currentPhaseName(prior))) return false;
  const request = leaseOf(next);
  if (request?.kind !== "follow-up" && request?.kind !== "decision-provided")
    return false;
  if (str(halt.author) !== str(next?.author)) return false;
  const gap =
    Date.parse(String(next?.created_at)) - Date.parse(String(halt.created_at));
  return Number.isFinite(gap) && gap >= 0 && gap <= SAME_REQUEST_MS;
}

/**
 * The whole trail, oldest first. The store returns comments in insertion
 * order already, but the sort makes chronology explicit rather than inherited —
 * and events written within the same second keep their original order.
 */
export function buildTimeline(comments: RawComment[]): TimelineEvent[] {
  const context: TimelineContext = { commands: checkCommands(comments) };
  const ordered = comments
    .map((comment, index) => ({
      comment,
      event: parseTimelineComment(comment, context),
      index,
    }))
    .sort((a, b) => {
      const at = Date.parse(a.event.at);
      const bt = Date.parse(b.event.at);
      if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) {
        return at - bt;
      }
      return a.index - b.index;
    });
  return ordered
    .filter(
      ({ comment }, position) =>
        !ownHaltOfFollowUp(comment, ordered[position + 1]?.comment),
    )
    .map(({ event }) => event);
}
