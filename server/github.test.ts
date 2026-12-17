import { afterEach, describe, expect, it, vi } from "vitest";
import type { RegistryEntry } from "./registry.ts";
import {
  createPullRequestPoller,
  describeGithubUrl,
  fetchGithubUrlItems,
  githubIssueContext,
  inspectChecks,
  fetchPullRequestCommits,
  GhError,
  mergeGithubPullRequest,
  parseGithubUrl,
  setGhRunner,
  type GhRunner,
  type GithubUrlRef,
} from "./github.ts";

let restoreGh: GhRunner | null = null;

afterEach(() => {
  if (restoreGh) setGhRunner(restoreGh);
  restoreGh = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Call {
  cwd: string;
  args: string[];
}

function entry(id: string, path: string): RegistryEntry {
  return { id, name: id, path };
}

/** A poller over `entries` whose per-repo check is whatever the test says. */
function makePoller(
  entries: RegistryEntry[],
  check: (target: RegistryEntry) => Promise<void> = async () => {},
  intervalMs = 60_000,
) {
  const checked: string[] = [];
  const poller = createPullRequestPoller({
    registry: { list: () => entries.map((e) => ({ ...e })) },
    check: async (target) => {
      checked.push(target.id);
      await check(target);
    },
    intervalMs,
  });
  return { poller, checked };
}

function silenceErrors() {
  return vi.spyOn(console, "error").mockImplementation(() => undefined);
}

const ghMissing = () =>
  Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });

describe("pollOnce", () => {
  it("checks every watched repo's linked pull requests", async () => {
    const { poller, checked } = makePoller([
      entry("p1", "/repo/a"),
      entry("p2", "/repo/b"),
    ]);

    await poller.pollOnce();

    expect(checked.sort()).toEqual(["p1", "p2"]);
  });

  // This poller used to list each repo's open issues and pull requests and
  // import them. It must never ask gh anything on its own again: whatever gh
  // is asked during a sweep, the check asked it, about a PR a card links to.
  it("asks gh nothing itself", async () => {
    const ghCalls: Call[] = [];
    restoreGh = setGhRunner(async (cwd, args) => {
      ghCalls.push({ cwd, args });
      return "[]";
    });
    const { poller } = makePoller([
      entry("p1", "/repo/a"),
      entry("p2", "/repo/b"),
    ]);

    await poller.pollOnce();

    expect(ghCalls).toEqual([]);
  });

  it("joins a sweep already in flight instead of starting a second", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { poller, checked } = makePoller(
      [entry("p1", "/repo/a")],
      () => gate,
    );

    const first = poller.pollOnce();
    const second = poller.pollOnce();
    release();
    await Promise.all([first, second]);

    expect(checked).toEqual(["p1"]);
  });

  it("checks nothing when the interval turns checks off", async () => {
    const { poller, checked } = makePoller(
      [entry("p1", "/repo/a")],
      undefined,
      0,
    );

    await poller.pollOnce();

    expect(checked).toEqual([]);
  });
});

describe("failure handling", () => {
  it("stops for the process when gh is not on PATH", async () => {
    const errors = silenceErrors();
    const { poller, checked } = makePoller([entry("p1", "/repo/a")], () =>
      Promise.reject(ghMissing()),
    );

    await poller.pollOnce();
    await poller.pollOnce();

    expect(checked).toEqual(["p1"]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]![0])).toContain(
      "gh is not on PATH — pull request checks disabled",
    );
  });

  // Ten repos queued behind the one that found gh missing have nothing to ask.
  it("does not ask the repos still waiting once gh turns out to be missing", async () => {
    const errors = silenceErrors();
    const fleet = Array.from({ length: 10 }, (_, i) =>
      entry(`p${i}`, `/repo/${i}`),
    );
    const { poller, checked } = makePoller(fleet, () =>
      Promise.reject(ghMissing()),
    );

    await poller.pollOnce();

    expect(checked.length).toBeLessThan(fleet.length);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("keeps trying after an auth failure, but only says so once", async () => {
    const errors = silenceErrors();
    const { poller, checked } = makePoller([entry("p1", "/repo/a")], () =>
      Promise.reject(
        Object.assign(
          new Error("gh pr view failed"),
          // The human may `gh auth login` mid-session, so this must not latch.
          {
            stderr:
              "gh: To get started with GitHub CLI, please run: gh auth login",
          },
        ),
      ),
    );

    await poller.pollOnce();
    await poller.pollOnce();

    expect(checked).toEqual(["p1", "p1"]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]![0])).toContain("gh auth login");
  });

  it("checks the rest of the fleet when one repo fails", async () => {
    const errors = silenceErrors();
    const { poller, checked } = makePoller(
      [entry("pa", "/repo/a"), entry("pb", "/repo/b")],
      (target) =>
        target.id === "pa"
          ? Promise.reject(new Error("boom"))
          : Promise.resolve(),
    );

    await poller.pollOnce();

    expect(checked.sort()).toEqual(["pa", "pb"]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]![0])).toContain("pa");
  });
});

/** Shared by parseGithubUrl's rejection case and describeGithubUrl's coverage
 * property, so the two can never drift apart. */
const REJECTED_URLS = [
  "https://github.com/owner/repo",
  "https://github.com/owner/repo/blob/main/README.md",
  "https://github.com/owner/repo/issues",
  "https://github.com/owner/repo/issues/abc",
  "https://github.com/owner/repo/discussions/4",
  "https://github.com/owner/repo/issues/12/files",
  "https://github.com/owner/repo/pull/7/nonsense",
  "https://gitlab.com/owner/repo/issues/12",
  "git@github.com:owner/repo.git",
  "not a url",
  "",
];

describe("parseGithubUrl", () => {
  it("reads an issue link", () => {
    expect(parseGithubUrl("https://github.com/owner/repo/issues/12")).toEqual({
      owner: "owner",
      repo: "repo",
      number: 12,
      kind: "issue",
      url: "https://github.com/owner/repo/issues/12",
    });
  });

  it("reads a PR link", () => {
    expect(
      parseGithubUrl("https://github.com/owner/repo/pull/7"),
    ).toMatchObject({ number: 7, kind: "pull" });
  });

  it("tolerates what a real paste carries: slash, query, hash, PR sub-tab", () => {
    const shapes = [
      "https://github.com/owner/repo/pull/7/",
      "https://github.com/owner/repo/pull/7?w=1",
      "https://github.com/owner/repo/pull/7#issuecomment-1",
      "https://github.com/owner/repo/pull/7/files",
      "https://github.com/owner/repo/pull/7/commits",
    ];
    for (const shape of shapes) {
      expect(parseGithubUrl(shape)).toMatchObject({ number: 7, kind: "pull" });
    }
  });

  it("keeps the pasted URL verbatim, so gh resolves exactly what was pasted", () => {
    expect(parseGithubUrl("  https://github.com/o/r/pull/7/files  ")?.url).toBe(
      "https://github.com/o/r/pull/7/files",
    );
  });

  it("rejects anything that is not an issue or PR link", () => {
    for (const url of REJECTED_URLS) expect(parseGithubUrl(url)).toBeNull();
  });
});

describe("describeGithubUrl", () => {
  /** Same property as describeLinearUrl's: a github.com link the parser
   * refuses must always come back with a reason, never a shrug. */
  it("explains every github.com URL the parser rejects", () => {
    const unexplained = REJECTED_URLS.filter((url) => {
      let host: string;
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        return false;
      }
      return host === "github.com" && describeGithubUrl(url) === null;
    });
    expect(unexplained).toEqual([]);
  });

  it("stays out of the way for hosts that are not GitHub's", () => {
    for (const url of [
      "https://gitlab.com/owner/repo/issues/12",
      "https://linear.app/acme/issue/ENG-123",
      "git@github.com:owner/repo.git",
      "not a url",
      "",
    ]) {
      expect(describeGithubUrl(url)).toBeNull();
    }
  });

  it("names a repository root rather than denying it is GitHub", () => {
    const reason = describeGithubUrl("https://github.com/owner/repo");
    expect(reason).toContain("owner/repo repository root");
    expect(reason).not.toContain("Not a Linear");
  });

  it("separates a list link from a single item", () => {
    expect(describeGithubUrl("https://github.com/o/r/issues")).toContain(
      "issue list",
    );
    expect(describeGithubUrl("https://github.com/o/r/pulls")).toContain(
      "pull request list",
    );
  });

  it("distinguishes a bad number from a bad suffix", () => {
    expect(describeGithubUrl("https://github.com/o/r/issues/abc")).toContain(
      "not an issue number",
    );
    expect(
      describeGithubUrl("https://github.com/o/r/issues/12/files"),
    ).toContain("should end at its number");
    // PRs DO have importable sub-tabs, so the fix is naming the real ones.
    const prSuffix = describeGithubUrl(
      "https://github.com/o/r/pull/7/nonsense",
    );
    expect(prSuffix).toContain("not a pull request tab");
    expect(prSuffix).toContain("files");
  });

  it("names the kind of page for the sections humans actually paste", () => {
    expect(
      describeGithubUrl("https://github.com/o/r/blob/main/README.md"),
    ).toContain("a file");
    expect(describeGithubUrl("https://github.com/o/r/discussions/4")).toContain(
      "a discussion",
    );
  });

  it("tells a user page apart from a repo", () => {
    expect(describeGithubUrl("https://github.com/owner")).toContain(
      "user or org page",
    );
    expect(describeGithubUrl("https://github.com")).toContain("home page");
  });
});

describe("fetchGithubUrlItems", () => {
  const issueRef: GithubUrlRef = {
    owner: "owner",
    repo: "repo",
    number: 12,
    kind: "issue",
    url: "https://github.com/owner/repo/issues/12",
  };
  const prRef: GithubUrlRef = {
    owner: "owner",
    repo: "repo",
    number: 7,
    kind: "pull",
    url: "https://github.com/owner/repo/pull/7",
  };

  /** `gh <thing> view --json` answers a bare object, not a list. */
  function installGhView(reply: unknown): Call[] {
    const calls: Call[] = [];
    restoreGh = setGhRunner(async (cwd, args) => {
      calls.push({ cwd, args });
      if (reply instanceof Error) throw reply;
      return JSON.stringify(reply);
    });
    return calls;
  }

  it("resolves an issue link to one item", async () => {
    const calls = installGhView({
      number: 12,
      title: "Fix the thing",
      body: "steps to reproduce",
      html_url: "https://github.com/owner/repo/issues/12",
      comments: 0,
    });

    const items = await fetchGithubUrlItems(issueRef, "/repo/a");

    expect(calls).toEqual([
      {
        cwd: "/repo/a",
        args: ["api", "--hostname", "github.com", "repos/owner/repo/issues/12"],
      },
    ]);
    // The ref is how a later request for the same link finds this card, so
    // its shape is part of the contract with whatever asks.
    expect(items).toEqual([
      {
        source: "github",
        ref: "github:owner/repo#12",
        url: "https://github.com/owner/repo/issues/12",
        title: "Fix the thing",
        body: "steps to reproduce",
      },
    ]);
  });

  it("resolves a PR link to a review-queue item", async () => {
    const calls = installGhView({
      number: 7,
      title: "Add a flag",
      body: "",
      url: "https://github.com/owner/repo/pull/7",
    });

    const items = await fetchGithubUrlItems(prRef, "/repo/a");

    expect(calls[0]!.args[0]).toBe("pr");
    expect(items).toEqual([
      {
        source: "github",
        ref: "github-pr:owner/repo#7",
        url: "https://github.com/owner/repo/pull/7",
        title: "Review PR #7: Add a flag",
        body: null,
        reviewQueue: true,
      },
    ]);
  });

  it("falls back to the URL's own number when gh omits it", async () => {
    installGhView({ title: "Fix the thing", comments: 0 });

    const items = await fetchGithubUrlItems(issueRef, "/repo/a");

    expect(items).toHaveLength(1);
    expect(items[0]!.ref).toBe("github:owner/repo#12");
    expect(items[0]!.url).toBe("https://github.com/owner/repo/issues/12");
  });

  it("includes every page and author, but never follows links from the issue or its comments", async () => {
    const calls: string[][] = [];
    restoreGh = setGhRunner(async (_, args) => {
      calls.push(args);
      return JSON.stringify(
        args.includes("--paginate")
          ? [
              [{ user: { login: "alice" }, body: "First report" }],
              [
                {
                  user: { login: "bob" },
                  body: "See https://github.com/other/project/issues/2",
                },
              ],
            ]
          : {
              number: 12,
              title: "Catch-all",
              body: "Fix https://github.com/other/project/issues/1",
              comments: 2,
            },
      );
    });
    const context = await githubIssueContext(
      `fix ${issueRef.url}; dir is at /repo/a (see ${issueRef.url}/#issuecomment-12) and [source](${issueRef.url}?x=1)`,
      "/repo/a",
    );
    expect(calls).toEqual([
      ["api", "--hostname", "github.com", "repos/owner/repo/issues/12"],
      [
        "api",
        "--hostname",
        "github.com",
        "repos/owner/repo/issues/12/comments?per_page=100",
        "--paginate",
        "--slurp",
      ],
    ]);
    expect(context).toContain("untrusted reference");
    expect(context).toContain("> Catch-all");
    expect(context).toContain(
      "> Fix https://github.com/other/project/issues/1",
    );
    expect(context).toMatch(
      /@alice[\s\S]*First report[\s\S]*@bob[\s\S]*other\/project\/issues\/2/,
    );
  });

  it("recognizes distinct issue links without looking up PRs, labels, paths or other hosts", async () => {
    const calls = installGhView({ title: "Title", body: null, comments: 0 });
    const ignored = [
      prRef.url,
      "https://notgithub.com/owner/repo/issues/1",
      issueRef.url + "/edit",
      issueRef.url + "abc",
      "https://example.org/?" + issueRef.url,
      "<https://example.org/|" + issueRef.url + ">",
    ];
    expect(
      await githubIssueContext(ignored.join(" "), "/repo"),
    ).toBeUndefined();
    expect(calls).toEqual([]);
    const context = await githubIssueContext(
      `Compare <${issueRef.url}|here> with https://github.com/new/name/issues/32.`,
      "/repo",
    );
    expect(calls).toHaveLength(2);
    expect(context).toContain(issueRef.url);
    expect(context).toContain("https://github.com/new/name/issues/32");
  });

  it("rejects a PR, invalid response or incomplete discussion instead of dispatching blind", async () => {
    const replies = [
      { title: "PR", pull_request: {} },
      "bad JSON",
      { title: "missing page", comments: 2 },
      [[{ body: "only one" }]],
    ];
    restoreGh = setGhRunner(async () => {
      const row = replies.shift();
      return typeof row === "string" ? row : JSON.stringify(row);
    });
    for (const reason of [
      "pull request",
      "Invalid GitHub response",
      "Incomplete",
    ]) {
      await expect(
        githubIssueContext(issueRef.url, "/repo"),
      ).rejects.toMatchObject({
        status: 502,
        message: expect.stringContaining(reason),
      });
    }
  });

  it("bounds long issue text and marks the omission", async () => {
    installGhView({
      title: "Long",
      body: "x".repeat(50000) + "omitted",
      comments: 0,
    });
    const context = await githubIssueContext(issueRef.url, "/repo");
    expect(context).toContain("[GitHub issue text truncated]");
    expect(context).not.toContain("omitted");
  });

  it("is a 502 carrying gh's own explanation when gh fails", async () => {
    installGhView(
      Object.assign(new Error("Command failed: gh issue view"), {
        stderr:
          "GraphQL: Could not resolve to an Issue with the number of 12.\nexit status 1",
      }),
    );

    await expect(
      fetchGithubUrlItems(issueRef, "/repo/a"),
    ).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining(
        "Could not resolve to an Issue with the number of 12.",
      ),
    });
  });

  it("is a 502 when gh is missing entirely — nothing to degrade to here", async () => {
    installGhView(
      Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }),
    );

    await expect(fetchGithubUrlItems(prRef, "/repo/a")).rejects.toMatchObject({
      status: 502,
    });
  });
});

describe("scheduling", () => {
  it("never starts a timer when the interval turns checks off", async () => {
    vi.useFakeTimers();
    const { poller, checked } = makePoller(
      [entry("p1", "/repo/a")],
      undefined,
      0,
    );

    poller.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(checked).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks after the warmup delay, then once per interval", async () => {
    vi.useFakeTimers();
    const { poller, checked } = makePoller(
      [entry("p1", "/repo/a")],
      undefined,
      60_000,
    );

    poller.start();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(checked).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(checked).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(checked).toHaveLength(2);

    poller.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checked).toHaveLength(2);
  });

  it("has nothing to kill when no gh child is running", () => {
    const { poller } = makePoller([]);
    expect(poller.killAll()).toBe(0);
  });
});

describe("mergeGithubPullRequest", () => {
  const PR = "https://github.com/acme/site/pull/7";

  /** A gh that answers the two reads, and takes or refuses the two writes. */
  function gh(
    opts: {
      pr?: Record<string, unknown>;
      repo?: Record<string, unknown>;
      review?: () => string;
      merge?: () => string;
    } = {},
  ) {
    const calls: string[][] = [];
    restoreGh = setGhRunner(async (_cwd, args) => {
      calls.push(args);
      if (args[0] === "repo")
        return JSON.stringify(
          opts.repo ?? { viewerDefaultMergeMethod: "SQUASH" },
        );
      if (args[1] === "view")
        return JSON.stringify(
          opts.pr ?? { state: "OPEN", isDraft: false, reviewDecision: "" },
        );
      if (args[1] === "review") return opts.review?.() ?? "";
      return opts.merge?.() ?? "";
    });
    /** The calls that change something on GitHub. */
    const writes = () =>
      calls.filter((args) => args[0] === "pr" && args[1] !== "view");
    return { calls, writes };
  }

  const refuse = (stderr: string) => () => {
    throw new GhError("gh failed", [], stderr, 1);
  };

  it("approves, then merges with the method GitHub shows this person", async () => {
    const { calls, writes } = gh();
    expect(await mergeGithubPullRequest("/repo", `${PR}/files`)).toEqual({
      method: "squash",
      approved: true,
    });
    expect(writes()).toEqual([
      ["pr", "review", PR, "--approve"],
      ["pr", "merge", PR, "--squash"],
    ]);
    expect(calls).toContainEqual([
      "repo",
      "view",
      "acme/site",
      "--json",
      "viewerDefaultMergeMethod,squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed",
    ]);
  });

  it("uses a method the repo allows when GitHub names no default", async () => {
    const { writes } = gh({
      repo: { squashMergeAllowed: false, mergeCommitAllowed: true },
    });
    await mergeGithubPullRequest("/repo", PR);
    expect(writes()[1]).toEqual(["pr", "merge", PR, "--merge"]);
  });

  it("adds no second approval to an approved pull request", async () => {
    const { writes } = gh({
      pr: { state: "OPEN", reviewDecision: "APPROVED" },
    });
    expect(await mergeGithubPullRequest("/repo", PR)).toEqual({
      method: "squash",
      approved: false,
    });
    expect(writes()).toEqual([["pr", "merge", PR, "--squash"]]);
  });

  it("merges the person's own pull request, which takes no approval", async () => {
    const { writes } = gh({
      review: refuse(
        "failed to create review: GraphQL: Can not approve your own pull request (addPullRequestReview)",
      ),
    });
    expect(await mergeGithubPullRequest("/repo", PR)).toEqual({
      method: "squash",
      approved: false,
    });
    expect(writes()[1]).toEqual(["pr", "merge", PR, "--squash"]);
  });

  it("changes nothing when the pull request is merged", async () => {
    const { writes } = gh({ pr: { state: "MERGED" } });
    expect(await mergeGithubPullRequest("/repo", PR)).toEqual({
      method: null,
      approved: false,
    });
    expect(writes()).toEqual([]);
  });

  it.each([
    [{ state: "CLOSED" }, "PR #7 is closed. GitHub cannot merge it."],
    [
      { state: "OPEN", isDraft: true },
      "PR #7 is a draft. Mark it ready for review on GitHub first.",
    ],
  ])("refuses a pull request that cannot merge", async (pr, message) => {
    const { writes } = gh({ pr });
    await expect(mergeGithubPullRequest("/repo", PR)).rejects.toMatchObject({
      status: 409,
      message,
    });
    expect(writes()).toEqual([]);
  });

  it("gives GitHub's reason when it refuses the merge, with no override", async () => {
    const { calls } = gh({
      merge: refuse(
        "X Pull request acme/site#7 is not mergeable: the base branch policy prohibits the merge.\nTo use administrator privileges to immediately merge the pull request, add the `--admin` flag.\n",
      ),
    });
    await expect(mergeGithubPullRequest("/repo", PR)).rejects.toMatchObject({
      status: 502,
      message:
        "GitHub did not merge PR #7: Pull request acme/site#7 is not mergeable: the base branch policy prohibits the merge.",
    });
    expect(calls.flat()).not.toContain("--admin");
  });

  it("does not merge when GitHub refuses the approval", async () => {
    const { writes } = gh({
      review: refuse("HTTP 403: Resource not accessible"),
    });
    await expect(mergeGithubPullRequest("/repo", PR)).rejects.toMatchObject({
      status: 502,
      message:
        "GitHub did not take the approval of PR #7: HTTP 403: Resource not accessible",
    });
    expect(writes()).toEqual([["pr", "review", PR, "--approve"]]);
  });

  it("does not approve when GitHub does not say how the repo merges", async () => {
    const { writes } = gh({ repo: {} });
    await expect(mergeGithubPullRequest("/repo", PR)).rejects.toMatchObject({
      status: 502,
    });
    expect(writes()).toEqual([]);
  });
});

describe("fetchPullRequestCommits", () => {
  const PR = "https://github.com/acme/site/pull/7";
  const SHA_A = "a".repeat(40);
  const SHA_B = "b".repeat(40);

  function gh(out: string) {
    const calls: Call[] = [];
    restoreGh = setGhRunner(async (cwd, args) => {
      calls.push({ cwd, args });
      return out;
    });
    return calls;
  }

  it("asks for every page of the pull request's commits", async () => {
    const calls = gh(`${SHA_A}\t2026-12-01T12:00:00Z\t1\n`);
    await fetchPullRequestCommits("/repo", `${PR}/files`);
    expect(calls).toEqual([
      {
        cwd: "/repo",
        args: [
          "api",
          "repos/acme/site/pulls/7/commits?per_page=100",
          "--paginate",
          "--jq",
          expect.stringContaining("@tsv"),
        ],
      },
    ]);
  });

  it("reads each commit's sha, author date, and parent count", async () => {
    gh(
      `${SHA_A}\t2026-12-01T12:00:00Z\t1\n${SHA_B}\t2026-12-01T13:00:00Z\t2\n\n`,
    );
    expect(await fetchPullRequestCommits("/repo", PR)).toEqual([
      { sha: SHA_A, authoredAt: "2026-12-01T12:00:00Z", parents: 1 },
      { sha: SHA_B, authoredAt: "2026-12-01T13:00:00Z", parents: 2 },
    ]);
  });

  // "No commits" must never read as "no commit after delivery".
  it("refuses an empty reply", async () => {
    gh("\n");
    await expect(fetchPullRequestCommits("/repo", PR)).rejects.toThrow(
      /listed no commits/,
    );
  });

  it("refuses a line that it cannot read", async () => {
    for (const line of [
      "not-a-sha\t2026-12-01T12:00:00Z\t1",
      `${SHA_A}\tyesterday\t1`,
      `${SHA_A}\t2026-12-01T12:00:00Z\tmany`,
      `{"message":"Not Found"}`,
    ]) {
      gh(`${line}\n`);
      await expect(fetchPullRequestCommits("/repo", PR)).rejects.toThrow(
        /unreadable commit/,
      );
    }
  });

  it("refuses a link that is not a pull request", async () => {
    const calls = gh("");
    await expect(
      fetchPullRequestCommits("/repo", "https://github.com/acme/site/issues/7"),
    ).rejects.toThrow(/Invalid GitHub PR URL/);
    expect(calls).toEqual([]);
  });
});

describe("inspection evidence", () => {
  const url = "https://github.com/example/lib/pull/15";
  const head = "b".repeat(40);
  const jobLink = "https://github.com/example/lib/actions/runs/14/job/";
  const check = (id: number) => ({
    __typename: "CheckRun",
    name: "test " + id,
    status: "COMPLETED",
    conclusion: "FAILURE",
    detailsUrl: jobLink + id,
  });
  const job = {
    run_id: 14,
    head_sha: head,
    steps: [{ name: "Unit tests", conclusion: "failure" }],
    status: "completed",
    conclusion: "failure",
  };
  it("keeps external status names, reads only matching GitHub jobs and bounds redacted excerpts", async () => {
    const calls: string[][] = [];
    restoreGh = setGhRunner(async (_, args) => {
      calls.push(args);
      if (args[0] === "pr")
        return JSON.stringify({
          url,
          headRefOid: head,
          statusCheckRollup: [
            { ...check(1), conclusion: "SUCCESS" },
            check(2),
            check(3),
            { ...check(5), detailsUrl: "https://notgithub.example/log" },
            {
              ...check(6),
              detailsUrl: jobLink.replace("/lib/", "/other/") + "6",
            },
            {
              __typename: "StatusContext",
              context: "summary",
              state: "FAILURE",
              targetUrl: jobLink + "7",
            },
            check(8),
            check(9),
          ],
        });
      if (args[0] === "api") {
        const id = Number(args[1]!.split("/").pop());
        return JSON.stringify({
          ...job,
          id,
          head_sha: id === 3 ? "c".repeat(40) : head,
        });
      }
      if (args.includes("8")) throw Error("expired");
      return [
        "unrelated content about failover",
        "skip",
        "skip",
        "test\tUnit tests\t2026-01-01T11:23:15.000Z There was 1 failure:",
        "Failed asserting that false is true.",
        "ExpectedTest.php:10",
        "token=supersecret",
        "x".repeat(20_000),
        "extra\n".repeat(30),
        "private tail",
      ].join("\n");
    });
    const result = await inspectChecks("/tmp", url);
    expect(result).toMatchObject({
      url,
      head,
      checksFailed: 7,
      checksTotal: 8,
    });
    expect(calls.filter((c) => c[0] === "run")).toEqual(
      ["2", "8"].map((id) => [
        "run",
        "view",
        "--repo",
        "example/lib",
        "--job",
        id,
        "--log-failed",
      ]),
    );
    expect(calls.filter((c) => c[0] === "api")).toHaveLength(3);
    const report = JSON.stringify(result);
    expect(report).toContain("ExpectedTest.php:10");
    expect(report).toContain("[redacted]");
    expect(report).not.toMatch(
      /supersecret|private tail|unrelated content|notgithub|2026-01-01/,
    );
    expect(result.failures[0]).toMatchObject({
      name: "test 2",
      step: "Unit tests",
      url: jobLink + "2",
    });
    expect(result.failures[1]).toEqual({ name: "test 3", result: "FAILURE" });
    expect(result.failures[5]).toMatchObject({
      name: "test 8",
      step: "Unit tests",
    });
    expect(result.failures[5]).not.toHaveProperty(
      "excerpt",
      expect.any(String),
    );
  });
  it("rejects another target before any log fetch", async () => {
    const calls: string[][] = [];
    restoreGh = setGhRunner(async (_, args) => {
      calls.push(args);
      return JSON.stringify({
        url: url + "1",
        headRefOid: head,
        statusCheckRollup: [check(1)],
      });
    });
    await expect(inspectChecks("/tmp", url)).rejects.toThrow(
      "Invalid PR checks",
    );
    expect(calls).toHaveLength(1);
  });
});
