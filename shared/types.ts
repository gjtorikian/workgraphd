/**
 * Shared contract between server and app. Both sides import from here;
 * neither side redefines these shapes. Changing this file is an
 * integration-level decision — see CONTRACT.md.
 */

export type WorkgraphPhase =
  | "draft"
  | "ready"
  | "planning"
  /** A recorded plan waiting on a human, lease released. */
  | "plan_review"
  | "implementing"
  | "reviewing"
  | "revising"
  | "verifying"
  | "accepted"
  | "escalated";

/** The store's native status column. pi-workgraph uses these four; lifecycle
 * semantics live in `workgraph_phase`, not here. */
export type IssueStatus = "open" | "in_progress" | "blocked" | "closed";

export type RiskTier = "low" | "medium" | "high";
export type WorkflowClass = "oneshot" | "reviewed" | "planned";
export type ExecutorRole =
  "planner" | "implementer" | "reviewer" | "revision" | "finalizer";

/** Parsed lease trio off issue metadata. `live` is computed server-side. */
export interface Lease {
  holder: string;
  epoch: number;
  /** RFC3339 as written by the holder. */
  expiresAt: string;
  live: boolean;
}

/** One board column. Issues map to exactly one column — see shared/columns.ts. */
export type BoardColumn =
  "draft" | "ready" | "working" | "reviewing" | "done" | "escalated";

export interface Issue {
  id: string;
  title: string;
  status: IssueStatus;
  priority: number;
  issueType: string;
  assignee: string | null;
  description: string | null;
  /** The acceptance criteria the judgment gate checks. */
  acceptance: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  dependencyCount: number;
  dependentCount: number;
  /** Lifecycle phase from workgraph_phase metadata; null = not stamped. */
  phase: WorkgraphPhase | null;
  /** True when the issue has no workgraph_lifecycle_version (pre-lifecycle). */
  legacy: boolean;
  riskTier: RiskTier | null;
  workflowClass: WorkflowClass | null;
  lease: Lease | null;
  /** Raw metadata for anything not lifted into typed fields. */
  metadata: Record<string, unknown>;
  /** Cached GitHub observation for the linked PR; never a lifecycle mutation. */
  pullRequest?: PullRequestStatus;
}

export interface PullRequestStatus {
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  mergedAt: string | null;
  checkedAt: string;
  githubHead?: string;
  checks?: "passing" | "failing" | "pending" | "none" | "unknown";
  checksFailed?: number;
  checksTotal?: number;
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED";
  mergeState?: string;
  draft?: boolean;
  comments?: number;
  reviews?: number;
}

export interface ProjectSummary {
  /** Stable id (slug of the path). */
  id: string;
  /** Directory basename, or user-supplied label. */
  name: string;
  /** Absolute path of the repo. */
  path: string;
  /** Set when the last read failed (missing directory, unreadable store). */
  error: string | null;
  /** Whether the repo has a pi-workgraph store yet. A repo without one is
   * not broken — nobody has given it work. The first issue creates it. */
  hasStore: boolean;
  counts: {
    total: number;
    byColumn: Record<BoardColumn, number>;
  };
  /** Number of live leases right now. */
  activeAgents: number;
  /** Last successful read, ISO. */
  refreshedAt: string | null;
}

export interface ProjectDetail extends ProjectSummary {
  issues: Issue[];
}

/** An issue on the all-repos board: the issue plus the repo it lives in. */
export interface WorkIssue extends Issue {
  projectId: string;
  projectName: string;
}

/** A coordinator's state without its activity log — what the board needs to
 * draw cards and run notices. The drawer reads the full RunStatus itself. */
export type RunSummary = Omit<RunStatus, "activity">;

/** GET /api/work — every watched repo's issues in one read. */
export interface WorkSnapshot {
  projects: ProjectSummary[];
  issues: WorkIssue[];
  runs: RunSummary[];
}

/** One role's entry in pi-workgraph's tier table. `model` is `provider/id`
 * and may use `*` globs; an absent `thinking` inherits, it is not "off". */
export interface TierSpec {
  model: string;
  thinking?: string;
}

/** pi-workgraph's `tiers` table in Pi's settings: role → model. */
export type WorkgraphTiers = Record<string, TierSpec>;

/** GET/PUT /api/workgraph-settings — the machine-level tier table, read from
 * and written to the user's own Pi settings. */
export interface WorkgraphSettingsView {
  /** The file a save writes the table to, as the user would type it:
   * `workgraph.json` in Pi's agent directory when that file exists, else
   * `settings.json`. */
  path: string;
  /** The key the table sits under in that file: `tiers` in a workgraph.json,
   * `workgraph.tiers` in a settings.json. */
  key: string;
  tiers: WorkgraphTiers;
  /** Watched repos whose own `.pi/` settings set tiers — those win there. */
  overriddenIn: { projectId: string; name: string }[];
}

/** One user-created group header for the watched repos. */
export interface ProjectSection {
  /** Stable id minted when the section is created; never reused. */
  id: string;
  name: string;
  /**
   * The registered projects in this section, as a SET. Position in this array
   * carries no meaning — the rail always renders a section alphabetically —
   * so it is stored in a canonical order purely to keep the file stable.
   */
  projectIds: string[];
  /**
   * Folded shut in the rail: the header shows, the projects do not. Absent
   * means open, so layouts written before sections could collapse load
   * expanded. Display only — a collapsed section still holds its projects and
   * still accepts drops, and an active filter shows its matches anyway.
   */
  collapsed?: boolean;
}

/**
 * GET/PUT /api/projects-layout — how the human arranged the left rail.
 *
 * It is a VIEW over the registry, not a second registry: ids that no longer
 * resolve are ignored, and any registered project no section claims shows up
 * in the implicit default group. Nothing here can hide a project, and the
 * default group needs no storage because it is exactly that complement.
 *
 * The human orders the SECTIONS; projects inside them are always alphabetical.
 */
export interface ProjectsLayout {
  /** Sections in display order, below the implicit default group. */
  sections: ProjectSection[];
}

/** Machine-wide choices reported by the installed Pi CLI. */
export interface PiOptions {
  models: { provider: string; id: string }[];
  thinkingLevels: string[];
}

/** UI-stored workgraph launch configuration. pi-workgraph is configured by
 * CLI flags/env, so the UI persists this and generates the launch command;
 * it does not write these values anywhere else. There is exactly one, GLOBAL,
 * config — every project launches from it. */
export interface WorkgraphLaunchConfig {
  leaseTtlMs?: number;
  heartbeatMs?: number;
  pollMs?: number;
  /** --workgraph-dispatch (kill switch). */
  dispatch?: boolean;
  /** --workgraph-compat-in-session-executor */
  compatInSession?: boolean;
  /** Optional task performed after verification, before closure. */
  finalization?: { instructions: string; timeoutMs?: number };
  subagentsExecutor?: {
    enabled: boolean;
    versionRange?: string;
    /** Skills only. Which model plays a role is `workgraph.tiers` in Pi's
     * settings (see WorkgraphTiers) — a model here would mask that table. */
    options?: Partial<Record<ExecutorRole, { skills?: string[] }>>;
    routes?: Partial<
      Record<WorkflowClass, Partial<Record<ExecutorRole, string>>>
    >;
  };
}

export interface ApproveRequest {
  /**
   * Optional, and the board never asks: pi-workgraph reads a missing
   * `workgraph_risk_tier` as medium. An explicit value still wins, so an API
   * caller can state one.
   */
  riskTier?: RiskTier;
  acceptanceCriteria?: string;
  /** 0–4, written in the same store write as the approval metadata. Omitted
   * leaves whatever the issue already had. */
  priority?: number;
  /** The repo's check, typed in the dialog because none was known. Saved for
   * the repo (shared/check.ts), so it is asked once. */
  check?: { command: string; setup?: string | null };
}

/** Type is deliberately absent: nothing dispatches on it, so new issues take
 * the store's default ("task") and the field stays out of the dialog. */
export interface CreateIssueRequest {
  /** Left out, the title is taken from the description (shared/title.ts).
   * One of the two has to say something. */
  title?: string;
  description?: string;
  priority?: number;
}

/** Where an imported issue came from. */
export type ImportSource = "linear" | "github" | "slack";

/** POST /api/projects/:id/import — one Linear, GitHub, or Slack link (`url`)
 * or several (`urls`), never both. The Import dialog and outside tools use
 * the same request. */
export interface ImportRequest {
  url?: string;
  /**
   * Several links in one request, at most 100. All are resolved before
   * anything is created, so a request lands whole or changes nothing.
   */
  urls?: string[];
  /**
   * Create a card even when the link already has one in this repo. Left
   * out, such a link is skipped — so repeating a request creates nothing.
   */
  force?: boolean;
}

/**
 * The delete succeeded whenever this comes back — a failure is an error
 * response, not an `ok: false`. `warning` is present only when the issue's
 * worker could not confirm it stopped: the issue is gone, the process that
 * was working on it may not be.
 */
export interface DeleteIssueResult {
  ok: true;
  warning?: string;
}

export interface ImportResult {
  /** Where the link came from; for a batch, the first link's source. */
  source: ImportSource;
  /** The cards this import created, normalized. An issue is already
   * running by the time this is read; a pull request waits for its review. */
  created: Issue[];
  /** External refs skipped because this repo already has a card for them. */
  skipped: string[];
  /** The cards those skipped links already have, so a caller can act on
   * them (send a follow-up, say) without searching for them. */
  existing: { ref: string; id: string }[];
  /** Pull request cards that were given the request's instructions and made
   * ready to run. Empty when the request carried none. */
  started: string[];
  /** Human-readable degradations ("LINEAR_API_KEY not set — imported the
   * link only"), never errors — errors answer as non-2xx. */
  notes: string[];
}

/** POST /api/projects/:id/attachments — raw image body (content-type is the
 * image MIME, `?name=` carries the original filename). */
export interface AttachmentUpload {
  /** Repo-relative markdown target, e.g. ".workgraph/attachments/shot-1a2b.png".
   * Written into the description so an executor with the repo as cwd can
   * open the same file the human attached. */
  markdownPath: string;
  /** The same file served back for the UI. */
  url: string;
}

/** POST /api/choose-folder — the native folder chooser's answer. A browser
 * cannot produce an absolute filesystem path, so the local server asks the OS.
 * `null` means the user dismissed the dialog, which is not an error. */
export interface ChosenFolder {
  path: string | null;
}

export interface SetStatusRequest {
  status: Extract<IssueStatus, "open" | "in_progress" | "blocked" | "closed">;
}

export interface RecordedPlan {
  summary: string | null;
  steps: { description: string; targets: string[]; rationale: string | null }[];
  risks: string[];
  /** The planner's suggested criteria, not the approved issue criteria. */
  acceptanceCriteria: string | null;
  foldedSteps: number;
  truncated: boolean;
}

/** One gate result, from a `workgraph-proof gate` record. */
export interface GateProof {
  record: "gate";
  /** The gate name: `check`, `scope`, `tree-binding`, ... */
  gate: string;
  /** `pass`, `violation`, `not-applicable` or `unknown`. */
  result: string;
  /** The gate stopped the work. */
  blocked: boolean;
  /** The gate only observes, and this result stops work when it enforces. */
  wouldBlock: boolean;
  reason: string | null;
  attempt: number | null;
}

/**
 * One run of the check command. A `receipt` is the run on the work. A
 * `base-receipt` is the run on the code that the work started from.
 */
export interface CheckProof {
  record: "receipt" | "base-receipt";
  passed: boolean;
  /** Why the run did not pass: `exited 1`, `timed out after 600s`. */
  reason: string | null;
  /** The command text. Null when the trail does not have it. */
  command: string | null;
  durationMs: number | null;
  /** The last lines that the command printed, with no color codes. */
  logTail: string | null;
  attempt: number | null;
}

/** The record that the work was accepted, with the result of each gate. */
export interface StampProof {
  record: "stamp" | "stamp-amended";
  /** The latest result of each gate, by gate name. */
  gates: Record<string, string>;
}

/** A `workgraph-proof <record> {json}` comment, as Activity shows it. */
export type ProofRecord = GateProof | CheckProof | StampProof;

/** One event in an issue's control-plane timeline, newest last. Parsed
 * from the issue's comments: workgraph-lease / workgraph-verdict /
 * workgraph-plan / workgraph-proof prefixes become typed events; everything
 * else is a plain comment. */
export interface TimelineEvent {
  /** Stable comment id; older/malformed records may not have one. */
  id?: string;
  at: string;
  kind: "lease" | "verdict" | "plan" | "proof" | "comment";
  /** For lease events: claim, renew, release, reclaim, approve, ... */
  label: string;
  actor: string | null;
  /** Human-readable body or compacted JSON details. */
  detail: string | null;
  plan?: RecordedPlan;
  /** Set when `kind` is "proof". */
  proof?: ProofRecord;
  workflowRunId?: string;
  executionId?: string;
  role?: string;
  outcome?: string;
  artifacts?: string[];
  /** Original audit payload, capped at 64,000 characters for diagnostics. */
  diagnostics?: string;
}

/** Lifecycle of one project's `pi --mode rpc` coordinator run. */
export type RunState =
  | "starting"
  | "running"
  | "stopping"
  /** We stopped it (SIGTERM grace, or the SIGKILL fallback). */
  | "stopped"
  /** It exited on its own; exitCode set. */
  | "exited"
  /** ENOENT, preflight refusal, or exit within the startup window. */
  | "failed-to-start";

/** One digest line of the run's activity feed — never raw JSONL. */
export interface RunActivityEntry {
  requestId?: string;
  leaseEpoch?: number;
  /** ISO timestamp the entry was recorded. */
  at: string;
  kind: "turn" | "tool" | "message" | "lifecycle";
  /** One line, e.g. `tool: bash (git status)`, `turn ended`. */
  summary: string;
  issueId?: string;
  workflowRunId?: string;
  executionId?: string;
  role?: string;
  model?: string;
  links?: string[];
  executionState?: WorkerExecutionState;
  queuePosition?: number;
}

export type WorkerExecutionState =
  | "requested"
  | "accepted"
  | "queued"
  | "starting"
  | "working"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "finished";

/** Retained separately from the rolling log so a busy task cannot erase
 * the last known state of a quiet task. */
export interface WorkerExecution {
  issueId: string;
  workflowRunId: string;
  executionId?: string;
  role?: string;
  model?: string;
  state: WorkerExecutionState;
  stateAt: string;
  updatedAt: string;
  lastActivityAt?: string;
  latestReport?: RunActivityEntry;
  note: string;
  queuePosition?: number;
}

/** An unanswered coordinator tool call, separate from an issue's decision. */
export interface CoordinatorInput {
  toolCallId: string;
  startedAt: string;
  questions: Array<{
    question: string;
    options: Array<{ label: string; description?: string }>;
  }>;
  /** Older coordinators only retained a short diagnostics preview. */
  previewOnly?: boolean;
}

/** GET/POST/DELETE /api/projects/:id/run payload. In-memory only — a
 * restarted server forgets runs. */
export interface RunStatus {
  controlsConnected?: boolean;
  projectId: string;
  state: RunState;
  startedAt: string | null;
  exitCode: number | null;
  /** failed-to-start reason / stderr tail. */
  error: string | null;
  /** Newest last, bounded (ring buffer). */
  activity: RunActivityEntry[];
  /** The dashboard observer has connected to this coordinator. */
  activityConnected?: boolean;
  executions?: WorkerExecution[];
  /** Pending coordinator questions, independent of the rolling activity log.
   * An empty array means input tracking is available and nothing is pending. */
  coordinatorInputs?: CoordinatorInput[];
  /** A human stopped this run; auto-launch waits for a human Launch. */
  autoPaused?: boolean;
}

/** Pushed over /ws. The client refetches on receipt — no delta protocol. */
export type ServerEvent =
  | { type: "projects-changed" }
  | { type: "project-refreshed"; projectId: string }
  | { type: "run-changed"; projectId: string };

/** Standard error envelope for non-2xx API responses. */
export interface ApiError {
  error: string;
}
