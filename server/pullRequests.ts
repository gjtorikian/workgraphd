import fs from "node:fs/promises";
import path from "node:path";
import {
  issuePullRequest,
  parsePullRequestStatus,
} from "../shared/pullRequest.ts";
import type { Issue, PullRequestStatus } from "../shared/types.ts";
import { isGhAuthFailure, isGhMissing, type MergeOutcome } from "./github.ts";
import type { RegistryEntry } from "./registry.ts";
import { registryPath } from "./registry.ts";

/** Read-only GitHub observations survive restarts; issue history stays in
 * the repo's work store. */
export class PullRequestCache {
  private statuses = new Map<string, PullRequestStatus>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file = path.join(
      path.dirname(registryPath()),
      "pull-requests.json",
    ),
  ) {}

  async load(): Promise<void> {
    try {
      const data = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (!Array.isArray(data.pullRequests)) return;
      for (const row of data.pullRequests) {
        const status = parsePullRequestStatus(row);
        if (status) this.statuses.set(status.url.toLowerCase(), status);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.error(
          "[pi-workgraph-ui] PR cache unavailable; linked cards stay visible:",
          String(error),
        );
    }
  }

  get(url: string): PullRequestStatus | undefined {
    return this.statuses.get(url.toLowerCase());
  }

  async save(statuses: PullRequestStatus[]): Promise<void> {
    if (!statuses.length) return;
    const job = this.writes
      .catch(() => undefined)
      .then(async () => {
        const next = new Map(this.statuses);
        for (const value of statuses) {
          const status = parsePullRequestStatus(value);
          if (status) next.set(status.url.toLowerCase(), status);
        }
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        try {
          await fs.writeFile(
            tmp,
            `${JSON.stringify({ version: 1, pullRequests: [...next.values()] })}\n`,
          );
          await fs.rename(tmp, this.file);
          this.statuses = next;
        } finally {
          await fs.rm(tmp, { force: true });
        }
      });
    this.writes = job;
    return job;
  }
}

/**
 * Refresh the status of every PR one repo's cards link to. The cards are the
 * whole input: a repo with no linked PR — or only merged ones — costs no gh
 * call at all, so this can run over every watched repo.
 *
 * Throws only when gh itself is unusable (not installed, not logged in). No
 * other PR would fare better, and the poller says so once instead of this
 * saying it once per card.
 */
export function createPullRequestTracker(deps: {
  cache: PullRequestCache;
  issuesFor: (projectId: string) => readonly Issue[];
  linksFor?: (projectId: string) => readonly string[];
  fetch: (cwd: string, url: string) => Promise<PullRequestStatus>;
  onChanged: (projectId: string) => void;
}) {
  // Repos registered more than once can share a PR; join simultaneous checks.
  const pending = new Map<string, Promise<PullRequestStatus>>();
  return async (entry: RegistryEntry): Promise<void> => {
    const urls = new Map<string, string>();
    for (const issue of deps.issuesFor(entry.id)) {
      const ref = issuePullRequest(issue);
      if (ref) urls.set(ref.url.toLowerCase(), ref.url);
    }
    for (const link of deps.linksFor?.(entry.id) ?? [])
      urls.set(link.toLowerCase(), link);
    const observations: PullRequestStatus[] = [];
    let unusable: unknown = null;
    for (const [key, url] of urls) {
      // Merges are final. Keep checking CLOSED PRs because they can reopen.
      if (deps.cache.get(url)?.state === "MERGED") continue;
      try {
        let request = pending.get(key);
        if (!request) {
          request = deps
            .fetch(entry.path, url)
            .finally(() => pending.delete(key));
          pending.set(key, request);
        }
        observations.push(await request);
      } catch (error) {
        if (isGhMissing(error) || isGhAuthFailure(error)) {
          unusable = error;
          break;
        }
        // A missing PR, denied access, or rate limit is never evidence of merge.
        console.error(
          `[pi-workgraph-ui] Could not check ${url}:`,
          String(error),
        );
      }
    }
    // What was learned before gh gave out is still true.
    await deps.cache.save(observations);
    // Also apply already-cached merges to newly imported review-queue issues.
    deps.onChanged(entry.id);
    if (unusable) throw unusable;
  };
}

/** What the Merge button did, and what GitHub says about the pull request
 * after it. */
export interface MergeResult extends MergeOutcome {
  /** Null when GitHub did not answer after the merge. */
  status: PullRequestStatus | null;
}

/**
 * The Merge button on a review card: approve the card's pull request, merge
 * it, and put what GitHub says then on the board at once. Without the last
 * step, the card says "Review ready" until the next background check.
 *
 * GitHub can take a merge and not do it yet (a merge queue, or checks that
 * still run). The status in the result is the one fact about that.
 */
export function createPullRequestMerger(deps: {
  cache: PullRequestCache;
  merge: (cwd: string, url: string) => Promise<MergeOutcome>;
  fetch: (cwd: string, url: string) => Promise<PullRequestStatus>;
  onChanged: (projectId: string) => void;
}) {
  // A second press joins the first: one approval, one merge.
  const pending = new Map<string, Promise<MergeResult>>();
  return (entry: RegistryEntry, url: string): Promise<MergeResult> => {
    const key = url.toLowerCase();
    const running = pending.get(key);
    if (running) return running;
    const job = (async () => {
      const outcome = await deps.merge(entry.path, url);
      let status: PullRequestStatus | null = null;
      try {
        status = await deps.fetch(entry.path, url);
        await deps.cache.save([status]);
        deps.onChanged(entry.id);
      } catch (error) {
        // The merge is done. The background check reads the status later.
        console.error(
          `[pi-workgraph-ui] Could not check ${url} after the merge:`,
          String(error),
        );
      }
      return { ...outcome, status };
    })().finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
  };
}
