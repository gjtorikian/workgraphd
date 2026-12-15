/**
 * What the board knows about each watched repo: its issues, read from the
 * repo's work store, and the poll that decides when clients need to hear
 * about a change.
 *
 * A read is a synchronous SQLite query — microseconds to milliseconds — so
 * there is no rationing here: every repo is read at start, and re-read the
 * moment its store moves. "Moves" is SQLite's own `data_version`, which
 * changes whenever another process commits. A coordinator claiming an issue
 * is exactly that, so the board follows the fleet by asking each store one
 * cheap question a second rather than watching files or re-reading on a
 * timer.
 *
 * Clients are told only when something they would draw changed: every read
 * computes a digest over the normalized issues, and `onChanged` fires only
 * when that digest (or the repo's error, or whether it has a store at all)
 * actually moved.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { columnForIssue, emptyColumnCounts } from "../shared/columns.ts";
import type {
  Issue,
  ProjectSummary,
  PullRequestStatus,
} from "../shared/types.ts";
import { isLeaseLive, normalizeIssues } from "./normalize.ts";
import type { Registry, RegistryEntry } from "./registry.ts";
import { changeToken, listIssues } from "./store.ts";

/** How often each store is asked whether it moved. */
export const POLL_MS = 1_000;

interface ProjectState {
  issues: Issue[];
  error: string | null;
  /** False for a repo nobody has given work to yet — not an error. */
  hasStore: boolean;
  refreshedAt: string | null;
  digest: string;
  /** The store's change token as of this read; null when it could not be
   * taken, which makes the next poll read again. */
  token: string | null;
}

/**
 * Digest of the issue content clients care about. `lease.live` is excluded on
 * purpose: it is a function of the clock, and including it would make every
 * read near an expiry look like a change.
 */
export function digestIssues(issues: Issue[]): string {
  const hash = createHash("sha256");
  for (const issue of [...issues].sort((a, b) => a.id.localeCompare(b.id))) {
    hash.update(
      JSON.stringify({
        ...issue,
        pullRequest: issue.pullRequest && {
          ...issue.pullRequest,
          checkedAt: undefined,
        },
        lease: issue.lease ? { ...issue.lease, live: undefined } : null,
      }),
    );
    hash.update("\0");
  }
  return hash.digest("hex");
}

function summarize(
  entry: RegistryEntry,
  state: ProjectState,
  now: number,
): ProjectSummary {
  const byColumn = emptyColumnCounts();
  let activeAgents = 0;
  for (const issue of state.issues) {
    byColumn[columnForIssue(issue)] += 1;
    // Recomputed against `now`, not the flag cached at read time.
    if (issue.lease && isLeaseLive(issue.lease.expiresAt, now))
      activeAgents += 1;
  }
  return {
    id: entry.id,
    name: entry.name,
    path: entry.path,
    error: state.error,
    hasStore: state.hasStore,
    counts: { total: state.issues.length, byColumn },
    activeAgents,
    refreshedAt: state.refreshedAt,
  };
}

export class ProjectStore {
  private states = new Map<string, ProjectState>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly registry: Registry,
    private readonly onChanged: (projectId: string) => void,
    private readonly pullRequestFor: (
      issue: Issue,
    ) => PullRequestStatus | undefined = () => undefined,
  ) {}

  /** Read every watched repo, then keep following their stores. */
  start(): void {
    this.sync();
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), POLL_MS);
    // Never hold the process open just to poll.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Bring the cache in line with the registry after an add or remove. */
  sync(): void {
    const entries = this.registry.list();
    const watched = new Set(entries.map((entry) => entry.id));
    for (const id of [...this.states.keys()]) {
      if (!watched.has(id)) this.states.delete(id);
    }
    for (const entry of entries) {
      if (!this.states.has(entry.id)) this.read(entry);
    }
  }

  /**
   * Re-read each repo whose store moved since the last look. A repo in an
   * error state is always re-read: that is how it recovers on its own.
   */
  poll(projectId?: string): void {
    for (const entry of this.registry.list()) {
      if (projectId !== undefined && entry.id !== projectId) continue;
      const state = this.states.get(entry.id);
      if (!state || state.error !== null) {
        this.read(entry);
        continue;
      }
      let token: string | null;
      try {
        // A repo with no store answers null here until it gets one — which
        // is what notices the first issue a coordinator creates in it. A
        // directory that vanished has to be noticed too, store or not.
        token = fs.existsSync(entry.path) ? changeToken(entry.path) : "gone";
      } catch {
        this.read(entry);
        continue;
      }
      if (token !== state.token) this.read(entry);
    }
  }

  /**
   * Re-read one repo now. Used after this server's own writes, which do not
   * move the store's change token (that only tracks OTHER processes), and
   * which a human is waiting to see.
   */
  refresh(projectId: string): void {
    const entry = this.registry.get(projectId);
    if (entry) this.read(entry);
  }

  private read(entry: RegistryEntry): ProjectState {
    const now = Date.now();
    const previous = this.states.get(entry.id);
    let next: ProjectState;
    try {
      if (!fs.existsSync(entry.path)) {
        // Registered directories do vanish (a deleted checkout, a reaped
        // tmp dir). Say so instead of showing a healthy empty repo.
        next = {
          issues: [],
          error: "directory missing",
          hasStore: false,
          refreshedAt: null,
          digest: "",
          token: null,
        };
      } else {
        // The token is taken BEFORE the rows. A commit landing between the
        // two is then re-read on the next poll; taken after, it would be
        // attributed to this read and never seen.
        const token = changeToken(entry.path);
        const rows = listIssues(entry.path);
        const issues = this.withPullRequests(normalizeIssues(rows ?? [], now));
        next = {
          issues,
          error: null,
          hasStore: rows !== null,
          refreshedAt: new Date(now).toISOString(),
          digest: digestIssues(issues),
          token,
        };
      }
    } catch (e) {
      next = {
        // Keep the last good snapshot visible behind the error rather than
        // blanking the repo's cards on one failed read.
        issues: previous?.issues ?? [],
        error: e instanceof Error ? e.message : String(e),
        hasStore: previous?.hasStore ?? false,
        refreshedAt: previous?.refreshedAt ?? null,
        digest: previous?.digest ?? "",
        token: null,
      };
    }
    this.states.set(entry.id, next);
    if (
      !previous ||
      previous.digest !== next.digest ||
      previous.error !== next.error ||
      previous.hasStore !== next.hasStore
    ) {
      this.onChanged(entry.id);
    }
    return next;
  }

  /** A repo's issues as last read; empty for an unknown repo. */
  issuesCached(projectId: string): readonly Issue[] {
    return this.states.get(projectId)?.issues ?? [];
  }

  private withPullRequests(issues: Issue[]): Issue[] {
    return issues.map((issue) => {
      const { pullRequest: _previous, ...base } = issue;
      const status = this.pullRequestFor(issue);
      return status ? { ...base, pullRequest: status } : base;
    });
  }

  /** Apply a GitHub observation without rewriting or re-reading an issue. */
  pullRequestsChanged(projectId: string): void {
    const state = this.states.get(projectId);
    if (!state) return;
    const issues = this.withPullRequests(state.issues);
    const digest = digestIssues(issues);
    state.issues = issues;
    if (digest === state.digest) return;
    state.digest = digest;
    this.onChanged(projectId);
  }

  summary(projectId: string): ProjectSummary | null {
    const entry = this.registry.get(projectId);
    const state = this.states.get(projectId);
    if (!entry || !state) return null;
    return summarize(entry, state, Date.now());
  }

  /** Every watched repo, in registry order. */
  summaries(): ProjectSummary[] {
    const now = Date.now();
    return this.registry.list().map((entry) => {
      const state = this.states.get(entry.id) ?? this.read(entry);
      return summarize(entry, state, now);
    });
  }
}
