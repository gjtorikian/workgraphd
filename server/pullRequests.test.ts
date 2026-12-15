import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PullRequestStatus } from "../shared/types.ts";
import {
  fetchGithubPullRequest,
  setGhRunner,
  type GhRunner,
} from "./github.ts";
import { normalizeIssue } from "./normalize.ts";
import {
  PullRequestCache,
  createPullRequestMerger,
  createPullRequestTracker,
} from "./pullRequests.ts";

const URL = "https://github.com/owner/repo/pull/437";
const NOW = "2026-09-09T18:00:00Z";
const status = (
  state: PullRequestStatus["state"],
  url = URL,
): PullRequestStatus => ({
  url,
  state,
  mergedAt: state === "MERGED" ? NOW : null,
  checkedAt: NOW,
});
const issue = (id: string, url = URL) =>
  normalizeIssue({
    id,
    title: id,
    status: "closed",
    metadata: {
      workgraph_finalization_result: JSON.stringify({ data: { prUrl: url } }),
    },
  });
const entry = { id: "p1", name: "repo", path: "/repo" };
const dirs: string[] = [];
let restoreGh: GhRunner | undefined;
afterEach(async () => {
  if (restoreGh) setGhRunner(restoreGh);
  restoreGh = undefined;
  vi.restoreAllMocks();
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});
async function cacheFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-prs-"));
  dirs.push(dir);
  return path.join(dir, "pull-requests.json");
}

describe("GitHub PR status lookup", () => {
  it("queries the exact URL, including PRs no longer in the open list", async () => {
    const runner = vi.fn(async () => JSON.stringify(status("MERGED")));
    restoreGh = setGhRunner(runner);
    expect(await fetchGithubPullRequest("/repo", `${URL}/files`)).toMatchObject(
      {
        ...status("MERGED"),
        checkedAt: expect.any(String),
      },
    );
    expect(runner).toHaveBeenCalledWith("/repo", [
      "pr",
      "view",
      URL,
      "--json",
      "url,state,mergedAt,headRefOid,statusCheckRollup,reviewDecision,mergeStateStatus,isDraft,comments,reviews",
      "--jq",
      ".comments |= length | .reviews |= length",
    ]);
  });

  it.each([
    { ...status("MERGED"), mergedAt: null },
    { ...status("MERGED"), mergedAt: "invalid" },
    status("MERGED", "https://github.com/owner/repo/pull/99"),
    { ...status("OPEN"), state: "missing" },
  ])("rejects invalid or unrelated observations", async (reply) => {
    restoreGh = setGhRunner(async () => JSON.stringify(reply));
    await expect(fetchGithubPullRequest("/repo", URL)).rejects.toThrow(
      "invalid status",
    );
  });
});

describe("PR reconciliation", () => {
  it("deduplicates linked cards, persists merges, and skips merged PRs after restart", async () => {
    const file = await cacheFile();
    const cache = new PullRequestCache(file);
    await cache.load();
    const fetch = vi.fn(async () => status("MERGED"));
    const onChanged = vi.fn();
    const issues = [issue("delivery"), issue("review")];
    await createPullRequestTracker({
      cache,
      fetch,
      issuesFor: () => issues,
      onChanged,
    })(entry);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledWith(entry.id);
    const reloaded = new PullRequestCache(file);
    await reloaded.load();
    expect(reloaded.get(URL)).toEqual(status("MERGED"));
    await createPullRequestTracker({
      cache: reloaded,
      fetch,
      issuesFor: () => issues,
      onChanged,
    })(entry);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(
      issues.every((i) => i.status === "closed" && i.pullRequest === undefined),
    ).toBe(true);
  });

  it("retains the last good state on errors and still checks other PRs", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const cache = new PullRequestCache(await cacheFile());
    await cache.save([status("OPEN")]);
    const other = "https://github.com/owner/repo/pull/435";
    const tracker = createPullRequestTracker({
      cache,
      issuesFor: () => [issue("a"), issue("b", other)],
      onChanged: vi.fn(),
      fetch: async (_cwd, url) => {
        if (url === URL) throw new Error("rate limited / inaccessible");
        return status("MERGED", other);
      },
    });
    await tracker(entry);
    expect(cache.get(URL)).toEqual(status("OPEN"));
    expect(cache.get(other)).toEqual(status("MERGED", other));
  });

  // One "gh is missing" is the whole story; the next card's PR would only
  // fail the same way. The poller reports it once and stops asking.
  it.each([
    [
      "gh is not installed",
      Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }),
    ],
    [
      "gh is not logged in",
      Object.assign(new Error("gh pr view failed"), {
        stderr: "To get started with GitHub CLI, please run: gh auth login",
      }),
    ],
  ])("stops and hands the failure up when %s", async (_what, failure) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const cache = new PullRequestCache(await cacheFile());
    const other = "https://github.com/owner/repo/pull/435";
    const fetch = vi.fn(async () => {
      throw failure;
    });
    const onChanged = vi.fn();
    const tracker = createPullRequestTracker({
      cache,
      issuesFor: () => [issue("a"), issue("b", other)],
      onChanged,
      fetch,
    });

    await expect(tracker(entry)).rejects.toBe(failure);

    expect(fetch).toHaveBeenCalledTimes(1);
    // Not this module's line to print, and never evidence of a merge.
    expect(errors).not.toHaveBeenCalled();
    expect(cache.get(URL)).toBeUndefined();
    expect(onChanged).toHaveBeenCalledWith(entry.id);
  });

  it("asks gh nothing for a repo whose cards link to no open PR", async () => {
    const cache = new PullRequestCache(await cacheFile());
    await cache.save([status("MERGED")]);
    const fetch = vi.fn(async () => status("MERGED"));
    const tracker = createPullRequestTracker({
      cache,
      issuesFor: () => [
        issue("merged"),
        normalizeIssue({ id: "plain", title: "no PR", status: "open" }),
      ],
      onChanged: vi.fn(),
      fetch,
    });

    await tracker(entry);

    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks PRs closed without merge again and observes a reopen", async () => {
    const cache = new PullRequestCache(await cacheFile());
    await cache.save([status("CLOSED")]);
    await createPullRequestTracker({
      cache,
      issuesFor: () => [issue("a")],
      fetch: async () => status("OPEN"),
      onChanged: vi.fn(),
    })(entry);
    expect(cache.get(URL)?.state).toBe("OPEN");
  });

  it("ignores a corrupt merge record and preserves concurrent cache updates", async () => {
    const file = await cacheFile();
    await fs.writeFile(
      file,
      JSON.stringify({
        pullRequests: [{ ...status("MERGED"), mergedAt: "bogus" }],
      }),
    );
    const cache = new PullRequestCache(file);
    await cache.load();
    expect(cache.get(URL)).toBeUndefined();
    const other = "https://github.com/owner/repo/pull/434";
    await Promise.all([
      cache.save([status("OPEN")]),
      cache.save([status("MERGED", other)]),
    ]);
    const reloaded = new PullRequestCache(file);
    await reloaded.load();
    expect(reloaded.get(URL)?.state).toBe("OPEN");
    expect(reloaded.get(other)?.state).toBe("MERGED");
  });
});

describe("the Merge button", () => {
  const outcome = { method: "squash" as const, approved: true };

  it("puts what GitHub says after the merge on the board at once", async () => {
    const cache = new PullRequestCache(await cacheFile());
    const changed: string[] = [];
    const merge = vi.fn(async () => outcome);
    const merger = createPullRequestMerger({
      cache,
      merge,
      fetch: async () => status("MERGED"),
      onChanged: (id) => changed.push(id),
    });
    expect(await merger(entry, URL)).toEqual({
      ...outcome,
      status: status("MERGED"),
    });
    expect(merge).toHaveBeenCalledWith("/repo", URL);
    expect(cache.get(URL)?.state).toBe("MERGED");
    expect(changed).toEqual(["p1"]);
  });

  it("joins a second press to the first", async () => {
    let release!: () => void;
    const merge = vi.fn(
      () =>
        new Promise<typeof outcome>((resolve) => {
          release = () => resolve(outcome);
        }),
    );
    const merger = createPullRequestMerger({
      cache: new PullRequestCache(await cacheFile()),
      merge,
      fetch: async () => status("MERGED"),
      onChanged: () => undefined,
    });
    const first = merger(entry, URL);
    const second = merger(entry, URL.toUpperCase());
    release();
    expect(await first).toEqual(await second);
    expect(merge).toHaveBeenCalledTimes(1);
    // A later press is a new request.
    const later = merger(entry, URL);
    release();
    await later;
    expect(merge).toHaveBeenCalledTimes(2);
  });

  it("keeps the merge when GitHub does not answer after it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cache = new PullRequestCache(await cacheFile());
    const merger = createPullRequestMerger({
      cache,
      merge: async () => outcome,
      fetch: async () => {
        throw new Error("timed out");
      },
      onChanged: () => undefined,
    });
    expect(await merger(entry, URL)).toEqual({ ...outcome, status: null });
    expect(cache.get(URL)).toBeUndefined();
  });

  it("records nothing when GitHub refuses the merge", async () => {
    const cache = new PullRequestCache(await cacheFile());
    const fetch = vi.fn(async () => status("OPEN"));
    const merger = createPullRequestMerger({
      cache,
      merge: async () => {
        throw new Error("the base branch policy prohibits the merge");
      },
      fetch,
      onChanged: () => undefined,
    });
    await expect(merger(entry, URL)).rejects.toThrow("prohibits the merge");
    expect(fetch).not.toHaveBeenCalled();
    expect(cache.get(URL)).toBeUndefined();
  });
});
