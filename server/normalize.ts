/**
 * A store row → the shared `Issue` shape.
 *
 * Everything here is defensive. Metadata is a JSON column that round-trips
 * values as written, and it has several writers: pi-workgraph stamps real
 * booleans and numbers, older records and hand edits hold strings ("1",
 * "true"). Keys are omitted when unset, and a half-written lease from a
 * crashed agent must degrade to "not live" rather than throw. Nothing in this
 * module ever throws on bad input — a garbled issue still renders on the
 * board.
 */
import type {
  IssueStatus,
  Issue,
  Lease,
  RiskTier,
  WorkgraphPhase,
  WorkflowClass,
} from "../shared/types.ts";
import { currentPhaseName } from "../shared/phaseNames.ts";
import type { StoreIssue } from "./store.ts";

/** A row as read from the store — or anything shaped like one. The reader
 * trusts none of it, so every field is optional and untyped. */
export type RawIssue = { [K in keyof StoreIssue]?: unknown };

const PHASES: readonly WorkgraphPhase[] = [
  "draft",
  "ready",
  "planning",
  "plan_review",
  "implementing",
  "reviewing",
  "revising",
  "verifying",
  "accepted",
  "escalated",
];

const STATUSES: readonly IssueStatus[] = [
  "open",
  "in_progress",
  "blocked",
  "closed",
];

const RISK_TIERS: readonly RiskTier[] = ["low", "medium", "high"];
const WORKFLOW_CLASSES: readonly WorkflowClass[] = [
  "oneshot",
  "reviewed",
  "planned",
];

export const LIFECYCLE_VERSION_KEY = "workgraph_lifecycle_version";
export const PHASE_KEY = "workgraph_phase";
export const RISK_TIER_KEY = "workgraph_risk_tier";
export const WORKFLOW_CLASS_KEY = "workgraph_workflow_class";
export const LEASE_HOLDER_KEY = "lease_holder";
export const LEASE_EPOCH_KEY = "lease_epoch";
export const LEASE_EXPIRES_KEY = "lease_expires_at";

/** Metadata values arrive as strings OR numbers OR booleans. Flatten to text. */
function metaString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return null;
}

/** Garbled or missing epochs are 0 — never NaN, never a thrown parse. */
function metaNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | null {
  const text = metaString(value);
  if (text === null) return null;
  return (allowed as readonly string[]).includes(text) ? (text as T) : null;
}

/** The stored phase by its current name (shared/phaseNames.ts). */
function storedPhase(value: unknown): string | null {
  const text = metaString(value);
  return text === null ? null : currentPhaseName(text);
}

function plainString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asMetadata(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

/** `live` per CONTRACT.md: a holder AND an expiry that parses to the future. */
export function isLeaseLive(expiresAt: string, now: number): boolean {
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) && at > now;
}

export function parseLease(
  metadata: Record<string, unknown>,
  now: number,
): Lease | null {
  const holder = metaString(metadata[LEASE_HOLDER_KEY]);
  // No holder means no lease at all, however much of the trio is left behind.
  if (holder === null) return null;
  const expiresAt = metaString(metadata[LEASE_EXPIRES_KEY]) ?? "";
  return {
    holder,
    epoch: metaNumber(metadata[LEASE_EPOCH_KEY]),
    expiresAt,
    live: isLeaseLive(expiresAt, now),
  };
}

export function normalizeIssue(raw: RawIssue, now = Date.now()): Issue {
  const metadata = asMetadata(raw.metadata);
  const priority = metaNumber(raw.priority);
  return {
    id: plainString(raw.id) ?? "",
    title: plainString(raw.title) ?? "",
    status: oneOf<IssueStatus>(raw.status, STATUSES) ?? "open",
    priority: Number.isFinite(priority) ? priority : 2,
    issueType: plainString(raw.issue_type) ?? "task",
    assignee: plainString(raw.assignee),
    description: plainString(raw.description),
    acceptance: plainString(raw.acceptance_criteria),
    createdAt: plainString(raw.created_at) ?? "",
    updatedAt: plainString(raw.updated_at) ?? "",
    closedAt: plainString(raw.closed_at),
    dependencyCount: metaNumber(raw.dependency_count),
    dependentCount: metaNumber(raw.dependent_count),
    phase: oneOf<WorkgraphPhase>(storedPhase(metadata[PHASE_KEY]), PHASES),
    legacy: metaString(metadata[LIFECYCLE_VERSION_KEY]) === null,
    riskTier: oneOf<RiskTier>(metadata[RISK_TIER_KEY], RISK_TIERS),
    workflowClass: oneOf<WorkflowClass>(
      metadata[WORKFLOW_CLASS_KEY],
      WORKFLOW_CLASSES,
    ),
    lease: parseLease(metadata, now),
    metadata,
  };
}

export function normalizeIssues(raws: RawIssue[], now = Date.now()): Issue[] {
  return raws
    .map((raw) => normalizeIssue(raw, now))
    .filter((issue) => issue.id.length > 0);
}

/**
 * Liveness is a function of the clock, so it is recomputed when the issue is
 * serialized rather than when it was fetched — a cached issue whose lease
 * expired during the cache window must not report `live: true`.
 */
export function withLiveness(issue: Issue, now = Date.now()): Issue {
  if (!issue.lease) return issue;
  const live = isLeaseLive(issue.lease.expiresAt, now);
  if (live === issue.lease.live) return issue;
  return { ...issue, lease: { ...issue.lease, live } };
}

export function withLivenessAll(issues: Issue[], now = Date.now()): Issue[] {
  return issues.map((issue) => withLiveness(issue, now));
}
