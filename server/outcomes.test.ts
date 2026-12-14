import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, PullRequestStatus } from "../shared/types.ts";
import type { PullRequestCommit } from "./github.ts";
import { normalizeIssue } from "./normalize.ts";
import {
  assessOutcome,
  createOutcomeRecorder,
  deliveriesTo,
  gradeMerge,
  latestStampRun,
  OUTCOME_MARKER,
  outcomesSwitchedOff,
  recordedOutcome,
  RETRY_MS,
  settledDelivery,
  writeOutcome,
} from "./outcomes.ts";
import { listComments, type StoreIssue } from "./store.ts";
import { scratch, seed, sql, stored, type Scratch } from "./testStore.ts";

const PR = "https://github.com/acme/site/pull/7";
const RUN = "run-1";
const BOARD = "pi-workgraph-ui@host";

/** Minutes after noon, as an ISO time. */
const at = (minutes: number) =>
  new Date(Date.UTC(2026, 11, 1, 12, minutes)).toISOString();

interface Line {
  text: string;
  created_at: string;
  author?: string;
}

const stamp = (run = RUN, minutes = 0): Line => ({
  text: `workgraph-proof stamp ${JSON.stringify({ workflowRunId: run, attempt: 1, gates: {}, check: "passed" })}`,
  created_at: at(minutes),
});

const delivered = (
  run = RUN,
  minutes = 5,
  overrides: Record<string, unknown> = {},
): Line => ({
  text: `workgraph-lease finalization-completed ${JSON.stringify({
    workflowRunId: run,
    executionId: "e1",
    outcome: "success",
    result: {
      outcome: "success",
      summary: "Opened the pull request.",
      data: { prUrl: PR, branch: "workgraph/wg-1", commit: "abc1234" },
    },
    ...overrides,
  })}`,
  created_at: at(minutes),
});

const outcomeLine = (
  payload: Record<string, unknown>,
  minutes = 30,
  author?: string,
): Line => ({
  text: `${OUTCOME_MARKER}${JSON.stringify({ summary: "s", ...payload })}`,
  created_at: at(minutes),
  ...(author ? { author } : {}),
});

const commit = (minutes: number, parents = 1): PullRequestCommit => ({
  sha: `${String(minutes).padStart(2, "0")}${"a".repeat(38)}`,
  authoredAt: at(minutes),
  parents,
});

const status = (
  state: PullRequestStatus["state"] = "MERGED",
): PullRequestStatus => ({
  url: PR,
  state,
  mergedAt: state === "MERGED" ? at(60) : null,
  checkedAt: at(61),
});

const closedIssue = (overrides: Partial<StoreIssue> = {}): StoreIssue => ({
  id: "wg-1",
  title: "t",
  status: "closed",
  priority: 2,
  issue_type: "task",
  created_at: at(0),
  updated_at: at(6),
  closed_at: at(6),
  metadata: { workgraph_workflow_run_id: RUN },
  dependency_count: 0,
  dependent_count: 0,
  ...overrides,
});

describe("latestStampRun", () => {
  it("names the run of the newest stamp", () => {
    expect(latestStampRun([stamp("run-1"), stamp("run-2", 9)])).toBe("run-2");
  });

  it("does not read an amendment, or a stamp that does not parse", () => {
    expect(
      latestStampRun([
        stamp("run-1"),
        {
          text: 'workgraph-proof stamp-amended {"workflowRunId":"run-9"}',
          created_at: at(2),
        },
        { text: "workgraph-proof stamp {not json", created_at: at(3) },
      ]),
    ).toBe("run-1");
    expect(latestStampRun([])).toBeNull();
  });
});

describe("deliveriesTo", () => {
  it("lists each successful delivery to the pull request, oldest first", () => {
    expect(
      deliveriesTo([delivered("run-2", 20), delivered("run-1", 5)], PR),
    ).toEqual([
      { workflowRunId: "run-1", at: Date.parse(at(5)) },
      { workflowRunId: "run-2", at: Date.parse(at(20)) },
    ]);
  });

  it("leaves out a delivery that failed, or went to another pull request", () => {
    const other = delivered("run-3", 9, {
      result: {
        outcome: "success",
        data: { prUrl: "https://github.com/acme/site/pull/8" },
      },
    });
    expect(
      deliveriesTo(
        [
          delivered("run-1", 5, { outcome: "failure" }),
          delivered("run-2", 7, {
            result: { outcome: "blocked", data: { prUrl: PR } },
          }),
          other,
        ],
        PR,
      ),
    ).toEqual([]);
  });

  it("matches the link whatever its case or page", () => {
    const line = delivered(RUN, 5, {
      result: {
        outcome: "success",
        data: { prUrl: "https://github.com/Acme/Site/pull/7/files" },
      },
    });
    expect(deliveriesTo([line], PR)).toHaveLength(1);
  });
});

describe("recordedOutcome", () => {
  it("reads the newest record for the run", () => {
    expect(
      recordedOutcome(
        [
          outcomeLine({ outcome: "abandoned", workflowRunId: RUN }, 30),
          outcomeLine(
            {
              outcome: "needed_fixes",
              fixRounds: 2,
              actor: BOARD,
              data: { prState: "MERGED" },
              workflowRunId: RUN,
            },
            40,
          ),
        ],
        RUN,
      ),
    ).toEqual({
      outcome: "needed_fixes",
      fixRounds: 2,
      actor: BOARD,
      data: { prState: "MERGED" },
    });
  });

  // An issue that closes again starts with no outcome.
  it("skips a record that grades an earlier close", () => {
    expect(
      recordedOutcome(
        [outcomeLine({ outcome: "clean", workflowRunId: "run-0" })],
        RUN,
      ),
    ).toBeNull();
  });

  it("counts a record that names no run", () => {
    expect(
      recordedOutcome([outcomeLine({ outcome: "clean" })], RUN)?.outcome,
    ).toBe("clean");
  });

  it("falls back to the valid record before a malformed one", () => {
    expect(
      recordedOutcome(
        [
          outcomeLine({ outcome: "clean", workflowRunId: RUN }, 30),
          { text: `${OUTCOME_MARKER}{broken`, created_at: at(31) },
          outcomeLine({ outcome: "great", workflowRunId: RUN }, 32),
        ],
        RUN,
      )?.outcome,
    ).toBe("clean");
  });

  it("takes the comment's author when the record names no actor", () => {
    expect(
      recordedOutcome([outcomeLine({ outcome: "clean" }, 30, "someone")], RUN)
        ?.actor,
    ).toBe("someone");
  });
});

describe("gradeMerge", () => {
  const one = [{ workflowRunId: RUN, at: Date.parse(at(5)) }];

  it("is clean when no commit was written after delivery", () => {
    expect(gradeMerge(one, [commit(1), commit(4)])).toEqual({
      outcome: "clean",
      commitsAfterDelivery: 0,
    });
  });

  it("counts the commits written after delivery as one round", () => {
    expect(gradeMerge(one, [commit(4), commit(10), commit(11)])).toEqual({
      outcome: "needed_fixes",
      fixRounds: 1,
      commitsAfterDelivery: 2,
    });
  });

  // The base branch brought in, not a fix.
  it("does not count a merge commit", () => {
    expect(gradeMerge(one, [commit(4), commit(10, 2)])).toEqual({
      outcome: "clean",
      commitsAfterDelivery: 0,
    });
  });

  it("counts a round for each delivery that fixes followed", () => {
    const three = [
      { workflowRunId: "run-1", at: Date.parse(at(5)) },
      { workflowRunId: "run-2", at: Date.parse(at(20)) },
      { workflowRunId: "run-3", at: Date.parse(at(40)) },
    ];
    // Two commits from the second run, none from the third (it only
    // merged), and one that a person pushed after the last delivery.
    expect(
      gradeMerge(three, [commit(4), commit(15), commit(16), commit(45)]),
    ).toEqual({
      outcome: "needed_fixes",
      fixRounds: 2,
      commitsAfterDelivery: 3,
    });
  });

  it("does not count a commit whose date cannot be read", () => {
    expect(
      gradeMerge(one, [{ sha: "a".repeat(40), authoredAt: "?", parents: 1 }]),
    ).toEqual({ outcome: "clean", commitsAfterDelivery: 0 });
  });
});

describe("assessOutcome", () => {
  const trail = [stamp(), delivered()];

  it("asks for the commits of a merged pull request", () => {
    expect(assessOutcome(closedIssue(), trail, status())).toEqual({
      kind: "needs-commits",
    });
  });

  it("records clean for a pull request merged as delivered", () => {
    expect(assessOutcome(closedIssue(), trail, status(), [commit(4)])).toEqual({
      kind: "record",
      record: {
        outcome: "clean",
        summary: "PR #7 merged with no commit after delivery.",
        data: {
          source: "pull-request",
          prUrl: PR,
          prState: "MERGED",
          commitsAfterDelivery: 0,
        },
        workflowRunId: RUN,
      },
    });
  });

  it("records the fixes and rounds of a pull request that needed more", () => {
    const assessment = assessOutcome(
      closedIssue({ metadata: { workgraph_workflow_run_id: "run-2" } }),
      [
        stamp("run-1"),
        delivered("run-1", 5),
        stamp("run-2", 18),
        delivered("run-2", 20),
      ],
      status(),
      [commit(4), commit(15), commit(30)],
    );
    expect(assessment).toMatchObject({
      kind: "record",
      record: {
        outcome: "needed_fixes",
        fixRounds: 2,
        summary: "PR #7 merged with 2 commits after delivery, in 2 rounds.",
        workflowRunId: "run-2",
      },
    });
  });

  it("says one commit and one round in the singular", () => {
    const assessment = assessOutcome(closedIssue(), trail, status(), [
      commit(9),
    ]);
    expect(assessment).toMatchObject({
      record: {
        summary: "PR #7 merged with 1 commit after delivery, in 1 round.",
      },
    });
  });

  it("records abandoned for a pull request closed without a merge", () => {
    expect(assessOutcome(closedIssue(), trail, status("CLOSED"))).toEqual({
      kind: "record",
      record: {
        outcome: "abandoned",
        summary: "PR #7 was closed and not merged.",
        data: { source: "pull-request", prUrl: PR, prState: "CLOSED" },
        workflowRunId: RUN,
      },
    });
  });

  it("grades only work that the gate closed", () => {
    const refused = (issue: StoreIssue, comments = trail) =>
      assessOutcome(issue, comments, status(), [commit(4)]);
    expect(refused(closedIssue({ status: "open" }))).toMatchObject({
      kind: "skip",
      again: false,
    });
    expect(
      refused(closedIssue({ close_reason: "override: I said so" })),
    ).toMatchObject({
      kind: "skip",
      reason: expect.stringMatching(/override/),
    });
    expect(refused(closedIssue(), [delivered()])).toMatchObject({
      kind: "skip",
      reason: expect.stringMatching(/close stamp/),
    });
    // The stamp is of an earlier run: the latest run closed without one.
    expect(
      refused(
        closedIssue({ metadata: { workgraph_workflow_run_id: "run-2" } }),
      ),
    ).toMatchObject({ kind: "skip", reason: expect.stringMatching(/stamp/) });
  });

  // The pull request is the evidence, and this close delivered none.
  it("does not grade a close whose run delivered no pull request", () => {
    expect(
      assessOutcome(
        closedIssue({ metadata: { workgraph_workflow_run_id: "run-2" } }),
        [stamp("run-1"), delivered("run-1"), stamp("run-2", 18)],
        status(),
        [commit(4)],
      ),
    ).toMatchObject({
      kind: "skip",
      reason: expect.stringMatching(/delivered no pull request/),
    });
  });

  it("leaves another reporter's record alone", () => {
    expect(
      assessOutcome(
        closedIssue(),
        [
          ...trail,
          outcomeLine({
            outcome: "needed_fixes",
            actor: "garen@laptop/abc",
            workflowRunId: RUN,
          }),
        ],
        status(),
        [commit(4)],
      ),
    ).toMatchObject({ kind: "skip", again: false });
  });

  // `unknown` says that nobody knew. The board does.
  it("replaces a record that says nobody knew", () => {
    expect(
      assessOutcome(
        closedIssue(),
        [
          ...trail,
          outcomeLine({
            outcome: "unknown",
            actor: "coordinator",
            workflowRunId: RUN,
          }),
        ],
        status(),
        [commit(4)],
      ),
    ).toMatchObject({ kind: "record", record: { outcome: "clean" } });
  });

  it("records one time for each state of the pull request", () => {
    const ours = (prState: string) =>
      outcomeLine({
        outcome: prState === "CLOSED" ? "abandoned" : "clean",
        actor: BOARD,
        data: { prState },
        workflowRunId: RUN,
      });
    expect(
      assessOutcome(closedIssue(), [...trail, ours("MERGED")], status()),
    ).toMatchObject({ kind: "skip", again: false });
    // Closed, opened again, and merged: the earlier record is replaced.
    expect(
      assessOutcome(closedIssue(), [...trail, ours("CLOSED")], status(), [
        commit(4),
      ]),
    ).toMatchObject({ kind: "record", record: { outcome: "clean" } });
  });

  it("waits while a step of pi-workgraph's own is expected to report", () => {
    expect(
      assessOutcome(
        closedIssue({
          metadata: {
            workgraph_workflow_run_id: RUN,
            workgraph_outcome_status: "pending",
          },
        }),
        trail,
        status(),
        [commit(4)],
      ),
    ).toMatchObject({ kind: "skip", again: true });
  });
});

describe("settledDelivery", () => {
  const card = (overrides: Partial<Issue> = {}): Issue =>
    ({
      ...normalizeIssue(
        closedIssue({
          metadata: {
            workgraph_finalization_result: JSON.stringify({
              data: { prUrl: PR },
            }),
          },
        }),
      ),
      pullRequest: status(),
      ...overrides,
    }) as Issue;

  it("is the status of a closed card's delivered pull request", () => {
    expect(settledDelivery(card())).toEqual(status());
    expect(settledDelivery(card({ pullRequest: status("CLOSED") }))).toEqual(
      status("CLOSED"),
    );
  });

  it("is nothing while the pull request is open or the card runs", () => {
    expect(settledDelivery(card({ pullRequest: status("OPEN") }))).toBeNull();
    expect(settledDelivery(card({ pullRequest: undefined }))).toBeNull();
    expect(settledDelivery(card({ status: "in_progress" }))).toBeNull();
  });

  // An imported pull request is a link, not something a run delivered.
  it("is nothing for a card whose run delivered no pull request", () => {
    expect(
      settledDelivery(card({ metadata: { workgraph_followup_pr_url: PR } })),
    ).toBeNull();
  });
});

describe("outcomesSwitchedOff", () => {
  it("is off for 0 or false, and when pull request checks are off", () => {
    expect(outcomesSwitchedOff({})).toBe(false);
    expect(outcomesSwitchedOff({ PWUI_OUTCOMES: "1" })).toBe(false);
    expect(outcomesSwitchedOff({ PWUI_OUTCOMES: "0" })).toBe(true);
    expect(outcomesSwitchedOff({ PWUI_OUTCOMES: " False " })).toBe(true);
    expect(outcomesSwitchedOff({ PWUI_GH_POLL_MS: "0" })).toBe(true);
    expect(outcomesSwitchedOff({ PWUI_GH_POLL_MS: "60000" })).toBe(false);
    expect(outcomesSwitchedOff({ PWUI_GH_POLL_MS: "" })).toBe(false);
  });
});

describe("with a real store", () => {
  let box: Scratch;
  let repo: string;

  beforeEach(() => {
    box = scratch();
    repo = box.repo();
  });
  afterEach(() => {
    box.cleanup();
    vi.restoreAllMocks();
  });

  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

  /** A gate-closed issue whose run delivered the pull request. */
  function closedCard(lines: Line[] = [stamp(), delivered()]): string {
    const id = seed(repo, {
      status: "closed",
      metadata: {
        workgraph_workflow_run_id: RUN,
        workgraph_finalization_result: JSON.stringify({
          outcome: "success",
          data: { prUrl: PR },
        }),
      },
    });
    for (const line of lines) {
      sql(
        repo,
        `INSERT INTO comments (issue_id, author, text, created_at) VALUES (${quote(id)}, 'coordinator', ${quote(line.text)}, ${quote(line.created_at)})`,
      );
    }
    return id;
  }

  const card = (id: string, state: PullRequestStatus["state"] = "MERGED") => ({
    ...normalizeIssue(stored(repo, id)),
    pullRequest: status(state),
  });

  function recorder(
    issues: () => Issue[],
    commits: (cwd: string, url: string) => Promise<PullRequestCommit[]>,
  ) {
    const clock = { now: Date.parse(at(90)) };
    const recorded: string[] = [];
    const asked: string[] = [];
    const logged: string[] = [];
    const rule = createOutcomeRecorder({
      registry: {
        get: (id) =>
          id === "p" ? { id: "p", name: "site", path: repo } : null,
      },
      issuesFor: issues,
      commits: async (cwd, url) => {
        asked.push(url);
        return commits(cwd, url);
      },
      onRecorded: (id) => recorded.push(id),
      off: () => false,
      now: () => clock.now,
      log: (line) => logged.push(line),
    });
    return { rule, clock, recorded, asked, logged };
  }

  const outcomes = (id: string) =>
    listComments(repo, id)
      .filter((comment) => comment.text.startsWith(OUTCOME_MARKER))
      .map(
        (comment) =>
          JSON.parse(comment.text.slice(OUTCOME_MARKER.length)) as Record<
            string,
            unknown
          >,
      );

  it("writes the record as pi-workgraph does", () => {
    const id = closedCard();
    writeOutcome(
      repo,
      id,
      {
        outcome: "needed_fixes",
        fixRounds: 2,
        summary: "PR #7 merged with 3 commits after delivery, in 2 rounds.",
        data: { source: "pull-request", prUrl: PR, prState: "MERGED" },
        workflowRunId: RUN,
      },
      BOARD,
    );
    const written = listComments(repo, id).slice(-2);
    expect(written[0]!.text).toBe(
      `workgraph-outcome outcome ${JSON.stringify({
        outcome: "needed_fixes",
        fixRounds: 2,
        summary: "PR #7 merged with 3 commits after delivery, in 2 rounds.",
        data: { source: "pull-request", prUrl: PR, prState: "MERGED" },
        actor: BOARD,
        workflowRunId: RUN,
      })}`,
    );
    expect(written[1]!.text).toMatch(
      /^workgraph-lease outcome-recorded \{"outcome":"needed_fixes","fixRounds":2,/,
    );
    expect(written.map((comment) => comment.author)).toEqual([BOARD, BOARD]);
    expect(stored(repo, id).metadata).toMatchObject({
      workgraph_outcome: "needed_fixes:2",
      workgraph_outcome_status: "recorded",
    });
    // An annotation: the issue stays closed.
    expect(stored(repo, id).status).toBe("closed");
  });

  it("grades a merged card one time, and reads the repo again", async () => {
    const id = closedCard();
    const h = recorder(
      () => [card(id)],
      async () => [commit(4)],
    );
    h.rule.evaluate("p");
    h.rule.evaluate("p");
    await h.rule.idle();

    expect(h.asked).toEqual([PR]);
    expect(h.recorded).toEqual(["p"]);
    expect(outcomes(id)).toEqual([
      expect.objectContaining({ outcome: "clean", workflowRunId: RUN }),
    ]);
    expect(stored(repo, id).metadata.workgraph_outcome).toBe("clean");
  });

  // The server started again: the record is on the trail already.
  it("asks GitHub nothing for a card that has its record", async () => {
    const id = closedCard();
    const first = recorder(
      () => [card(id)],
      async () => [commit(4)],
    );
    first.rule.evaluate("p");
    await first.rule.idle();

    const second = recorder(
      () => [card(id)],
      async () => [commit(4)],
    );
    second.rule.evaluate("p");
    await second.rule.idle();
    expect(second.asked).toEqual([]);
    expect(outcomes(id)).toHaveLength(1);
  });

  it("records abandoned without a call to GitHub", async () => {
    const id = closedCard();
    const h = recorder(
      () => [card(id, "CLOSED")],
      async () => [],
    );
    h.rule.evaluate("p");
    await h.rule.idle();
    expect(h.asked).toEqual([]);
    expect(stored(repo, id).metadata.workgraph_outcome).toBe("abandoned");
  });

  it("replaces abandoned when the pull request merges after all", async () => {
    const id = closedCard();
    let state: PullRequestStatus["state"] = "CLOSED";
    const h = recorder(
      () => [card(id, state)],
      async () => [commit(4), commit(50)],
    );
    h.rule.evaluate("p");
    await h.rule.idle();
    state = "MERGED";
    h.rule.evaluate("p");
    await h.rule.idle();

    expect(outcomes(id).map((record) => record.outcome)).toEqual([
      "abandoned",
      "needed_fixes",
    ]);
    expect(stored(repo, id).metadata.workgraph_outcome).toBe("needed_fixes:1");
  });

  // Silence is not clean.
  it("writes nothing when GitHub does not answer, and asks again later", async () => {
    const id = closedCard();
    let fail = true;
    const h = recorder(
      () => [card(id)],
      async () => {
        if (fail) throw new Error("HTTP 502");
        return [commit(4)];
      },
    );
    h.rule.evaluate("p");
    await h.rule.idle();
    expect(outcomes(id)).toEqual([]);
    expect(stored(repo, id).metadata.workgraph_outcome).toBeUndefined();
    expect(h.logged).toEqual([
      expect.stringMatching(/no outcome recorded for site .*HTTP 502/),
    ]);

    // Not before the wait is over.
    fail = false;
    h.rule.evaluate("p");
    await h.rule.idle();
    expect(h.asked).toHaveLength(1);

    h.clock.now += RETRY_MS;
    h.rule.evaluate("p");
    await h.rule.idle();
    expect(h.asked).toHaveLength(2);
    expect(stored(repo, id).metadata.workgraph_outcome).toBe("clean");
  });

  it("says one time that gh cannot be used", async () => {
    const one = closedCard();
    const two = closedCard();
    const h = recorder(
      () => [card(one), card(two)],
      async () => {
        throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
      },
    );
    h.rule.evaluate("p");
    await h.rule.idle();
    expect(h.logged).toHaveLength(1);
  });

  // A follow-up reopened the card while GitHub answered.
  it("writes nothing for a card that runs again before the answer", async () => {
    const id = closedCard();
    const h = recorder(
      () => [card(id)],
      async () => {
        sql(repo, `UPDATE issues SET status = 'open' WHERE id = ${quote(id)}`);
        return [commit(4)];
      },
    );
    h.rule.evaluate("p");
    await h.rule.idle();
    expect(outcomes(id)).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  it("leaves a card alone when the gate did not close it", async () => {
    const id = closedCard([delivered()]);
    const h = recorder(
      () => [card(id)],
      async () => [commit(4)],
    );
    h.rule.evaluate("p");
    await h.rule.idle();
    expect(h.asked).toEqual([]);
    expect(outcomes(id)).toEqual([]);
  });

  it("does nothing while it is switched off", async () => {
    const id = closedCard();
    const asked: string[] = [];
    const rule = createOutcomeRecorder({
      registry: { get: () => ({ id: "p", name: "site", path: repo }) },
      issuesFor: () => [card(id)],
      commits: async (_cwd, url) => {
        asked.push(url);
        return [commit(4)];
      },
      onRecorded: () => undefined,
      off: () => true,
    });
    rule.evaluate("p");
    await rule.idle();
    expect(asked).toEqual([]);
    expect(outcomes(id)).toEqual([]);
  });
});
