import { describe, expect, it } from "vitest";
import {
  buildTimeline,
  parseTimelineComment,
  type RawComment,
} from "./timeline.ts";

const AT = "2026-08-27T18:23:16Z";

function comment(text: string, overrides: RawComment = {}): RawComment {
  return {
    id: "c1",
    issue_id: "proj-1",
    author: "worker-a",
    text,
    created_at: AT,
    ...overrides,
  };
}

describe("lease events", () => {
  // The trail is never rewritten, so an old entry names the phase as it was
  // called then.
  it("names a phase from an old entry by its current name", () => {
    const event = parseTimelineComment(
      comment('workgraph-lease parked {"phase":"judging","attempt":2}'),
    );
    expect(event.detail).toBe("phase reviewing · attempt 2");
  });

  it("reads the kind off the prefix as the label", () => {
    const event = parseTimelineComment(
      comment('workgraph-lease claim {"epoch":1,"holder":"worker-a"}'),
    );
    expect(event.kind).toBe("lease");
    expect(event.label).toBe("claim");
    expect(event.at).toBe(AT);
    expect(event.actor).toBe("worker-a");
  });

  it("summarizes an approve by workflow class and risk tier", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-lease approve {"riskTier":"low","workflowClass":"oneshot",' +
          '"requestedWorkflowClass":"oneshot","acceptanceCriteria":null,"actor":"ui@host"}',
      ),
    );
    expect(event.detail).toBe("oneshot, risk low");
  });

  /** The promotion rule is the surprising part of an approve. */
  it("calls out a promoted workflow class", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-lease approve {"riskTier":"high","workflowClass":"reviewed",' +
          '"requestedWorkflowClass":"oneshot"}',
      ),
    );
    expect(event.detail).toBe("reviewed, risk high, promoted from oneshot");
  });

  it("summarizes a claim by holder and epoch", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-lease claim {"epoch":3,"holder":"worker-a","expires":"2026-08-27T19:00:00Z"}',
      ),
    );
    expect(event.detail).toBe("worker-a (epoch 3)");
  });

  it("summarizes a reclaim the same way as a claim", () => {
    const event = parseTimelineComment(
      comment('workgraph-lease reclaim {"epoch":4,"holder":"worker-b"}'),
    );
    expect(event.label).toBe("reclaim");
    expect(event.detail).toBe("worker-b (epoch 4)");
  });

  /** pi-workgraph spells this `expires`, not `expiresAt` — verified by probe. */
  it("summarizes a renew by its new expiry", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-lease renew {"epoch":3,"holder":"worker-a","expires":"2026-08-27T19:00:00Z"}',
      ),
    );
    expect(event.detail).toBe("until 2026-08-27T19:00:00Z");
  });

  it("still reads a renew that spells the field expiresAt", () => {
    const event = parseTimelineComment(
      comment('workgraph-lease renew {"expiresAt":"2026-08-27T19:00:00Z"}'),
    );
    expect(event.detail).toBe("until 2026-08-27T19:00:00Z");
  });

  it("summarizes a release by holder", () => {
    const event = parseTimelineComment(
      comment('workgraph-lease release {"epoch":3,"holder":"worker-a"}'),
    );
    expect(event.detail).toBe("worker-a");
  });

  it("leads with the reason on events that carry one", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-lease escalated {"reason":"fingerprint repeat","attempt":2}',
      ),
    );
    expect(event.label).toBe("escalated");
    expect(event.detail).toBe("fingerprint repeat · attempt 2");
  });

  it("handles the kinds the coordinator emits without bespoke summaries", () => {
    for (const kind of [
      "expire-detected",
      "lost-acquisition-race",
      "fencing-loss",
      "executor-rejected",
      "run-completed",
      "oneshot-closed",
    ]) {
      const event = parseTimelineComment(
        comment(`workgraph-lease ${kind} {"holder":"worker-a"}`),
      );
      expect(event.kind).toBe("lease");
      expect(event.label).toBe(kind);
    }
  });

  it("falls back to the raw JSON when the payload does not parse", () => {
    const event = parseTimelineComment(
      comment("workgraph-lease claim {not valid json"),
    );
    expect(event.kind).toBe("lease");
    expect(event.label).toBe("claim");
    expect(event.detail).toBe("{not valid json");
  });

  it("survives a lease line with no payload at all", () => {
    const event = parseTimelineComment(comment("workgraph-lease claim"));
    expect(event.label).toBe("claim");
    expect(event.detail).toBeNull();
  });

  /**
   * The payload parsed but carried nothing we know how to phrase. Showing the
   * raw JSON beats a blank row: the event still happened, and an operator
   * reading an audit trail would rather see the bytes than nothing.
   */
  it("shows the raw payload when it parses but has no recognizable fields", () => {
    const event = parseTimelineComment(
      comment('workgraph-lease claim {"x":1}'),
    );
    expect(event.detail).toBe('{"x":1}');
  });
});

describe("verdict events", () => {
  /**
   * Verdict payloads carry no `outcome` field — the pass/reject word opens
   * `summary`, which is what the label is read from.
   */
  it("labels a passing verdict from the summary prefix", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-verdict verdict {"summary":"pass blocking=0 advisory=2: naming",' +
          '"findings":[]}',
      ),
    );
    expect(event.kind).toBe("verdict");
    expect(event.label).toBe("pass");
    expect(event.detail).toBe("pass blocking=0 advisory=2: naming");
  });

  it("labels a rejecting verdict from the summary prefix", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-verdict verdict {"summary":"reject blocking=1 advisory=0: no tests"}',
      ),
    );
    expect(event.label).toBe("reject");
  });

  it("prefers an explicit outcome field if a future version adds one", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-verdict verdict {"outcome":"needs-work","summary":"reject blocking=1"}',
      ),
    );
    expect(event.label).toBe("needs-work");
  });

  it("falls back to the generic label when nothing identifies the outcome", () => {
    const event = parseTimelineComment(
      comment('workgraph-verdict verdict {"findings":[]}'),
    );
    expect(event.label).toBe("verdict");
  });

  it("falls back to the generic label on an unparseable payload", () => {
    const event = parseTimelineComment(
      comment("workgraph-verdict verdict {broken"),
    );
    expect(event.label).toBe("verdict");
    expect(event.detail).toBe("{broken");
  });
});

describe("plan events", () => {
  it("labels plans and summarizes them", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-plan plan {"summary":"3 steps: refactor the adapter"}',
      ),
    );
    expect(event.kind).toBe("plan");
    expect(event.label).toBe("plan");
    expect(event.detail).toBe("3 steps: refactor the adapter");
  });

  it("keeps older summary-only plans fully readable", () => {
    const long = "x".repeat(500);
    const event = parseTimelineComment(
      comment(`workgraph-plan plan {"summary":"${long}"}`),
    );
    expect(event.detail).toBe(long);
  });
});

describe("plain comments", () => {
  it("keeps a human comment whole", () => {
    const event = parseTimelineComment(
      comment("Looks good, but check the lease TTL."),
    );
    expect(event).toEqual({
      at: AT,
      kind: "comment",
      label: "comment",
      actor: "worker-a",
      detail: "Looks good, but check the lease TTL.",
    });
  });

  it("does not treat a mere mention of the prefix as an event", () => {
    const event = parseTimelineComment(
      comment("the workgraph-lease claim path is what I mean"),
    );
    expect(event.kind).toBe("comment");
  });

  it("does not match a prefix that is only a word stem", () => {
    const event = parseTimelineComment(comment("workgraph-leasing claim {}"));
    expect(event.kind).toBe("comment");
  });

  it("reports a missing author as null", () => {
    const event = parseTimelineComment(comment("hi", { author: undefined }));
    expect(event.actor).toBeNull();
  });

  it("reports a blank author as null", () => {
    const event = parseTimelineComment(comment("hi", { author: "   " }));
    expect(event.actor).toBeNull();
  });

  it("survives a comment with no text", () => {
    const event = parseTimelineComment(comment("", { text: undefined }));
    expect(event.kind).toBe("comment");
    expect(event.detail).toBeNull();
  });
});

describe("buildTimeline", () => {
  it("returns an empty trail for an issue with no comments", () => {
    expect(buildTimeline([])).toEqual([]);
  });

  it("orders events oldest first", () => {
    const events = buildTimeline([
      comment("second", { created_at: "2026-08-27T18:00:02Z" }),
      comment("first", { created_at: "2026-08-27T18:00:01Z" }),
      comment("third", { created_at: "2026-08-27T18:00:03Z" }),
    ]);
    expect(events.map((e) => e.detail)).toEqual(["first", "second", "third"]);
  });

  it("keeps insertion order for events in the same second", () => {
    const events = buildTimeline([
      comment("a", { created_at: AT }),
      comment("b", { created_at: AT }),
      comment("c", { created_at: AT }),
    ]);
    expect(events.map((e) => e.detail)).toEqual(["a", "b", "c"]);
  });

  it("keeps events with an unparseable timestamp in place", () => {
    const events = buildTimeline([
      comment("bad", { created_at: "not a date" }),
      comment("good", { created_at: AT }),
    ]);
    expect(events.map((e) => e.detail)).toEqual(["bad", "good"]);
  });

  it("parses a realistic mixed trail end to end", () => {
    const events = buildTimeline([
      comment(
        'workgraph-lease approve {"riskTier":"low","workflowClass":"oneshot","requestedWorkflowClass":"oneshot"}',
        { created_at: "2026-08-27T18:00:01Z", author: "pi-workgraph-ui@host" },
      ),
      comment(
        'workgraph-lease claim {"epoch":1,"holder":"worker-a","expires":"2026-08-27T18:05:00Z"}',
        { created_at: "2026-08-27T18:00:02Z" },
      ),
      comment('workgraph-plan plan {"summary":"2 steps"}', {
        created_at: "2026-08-27T18:00:03Z",
      }),
      comment(
        'workgraph-verdict verdict {"summary":"pass blocking=0 advisory=0"}',
        {
          created_at: "2026-08-27T18:00:04Z",
        },
      ),
      comment("ship it", {
        created_at: "2026-08-27T18:00:05Z",
        author: "garen",
      }),
    ]);

    expect(events.map((e) => [e.kind, e.label])).toEqual([
      ["lease", "approve"],
      ["lease", "claim"],
      ["plan", "plan"],
      ["verdict", "pass"],
      ["comment", "comment"],
    ]);
    expect(events[0]?.actor).toBe("pi-workgraph-ui@host");
    expect(events[4]?.detail).toBe("ship it");
  });
});

// A follow-up stops the card before it starts it again, so it writes a halt
// of its own. With no run at work, that halt is not something the person did.
describe("the halt a follow-up writes for itself", () => {
  const actor = "pi-workgraph-ui@host";
  const halt = (payload: Record<string, unknown>, at: string): RawComment =>
    comment(`workgraph-lease halted ${JSON.stringify(payload)}`, {
      id: "h",
      author: actor,
      created_at: at,
    });
  const request = (kind: string, at: string, author = actor): RawComment =>
    comment(
      `workgraph-lease ${kind} ${JSON.stringify({ instructions: "merge" })}`,
      {
        id: "f",
        author,
        created_at: at,
      },
    );
  const labels = (comments: RawComment[]): string[] =>
    buildTimeline(comments).map((event) => event.label);

  it("is left out when no run was at work", () => {
    expect(
      labels([
        halt(
          { priorPhase: null, epoch: 1, warning: null },
          "2026-12-03T20:27:03.934Z",
        ),
        request("follow-up", "2026-12-03T20:27:03.934Z"),
      ]),
    ).toEqual(["follow-up"]);
    expect(
      labels([
        halt(
          { priorPhase: "accepted", warning: null },
          "2026-12-03T20:27:03.000Z",
        ),
        request("decision-provided", "2026-12-03T20:27:04.500Z"),
      ]),
    ).toEqual(["decision-provided"]);
  });

  it("stays when it stopped a run, under the phase's former name too", () => {
    for (const priorPhase of ["implementing", "judging"]) {
      expect(
        labels([
          halt({ priorPhase, warning: null }, "2026-12-03T20:27:03.934Z"),
          request("follow-up", "2026-12-03T20:27:03.934Z"),
        ]),
      ).toEqual(["halted", "follow-up"]);
    }
  });

  it("stays when the worker could not be stopped", () => {
    expect(
      labels([
        halt(
          { priorPhase: null, warning: "The worker did not answer." },
          "2026-12-03T20:27:03.934Z",
        ),
        request("follow-up", "2026-12-03T20:27:03.934Z"),
      ]),
    ).toEqual(["halted", "follow-up"]);
  });

  it("stays when a person halted the card and followed up later", () => {
    expect(
      labels([
        halt({ priorPhase: null, warning: null }, "2026-12-03T20:27:03.000Z"),
        request("follow-up", "2026-12-03T20:27:09.000Z"),
      ]),
    ).toEqual(["halted", "follow-up"]);
  });

  it("stays when the next entry is not that follow-up", () => {
    const at = "2026-12-03T20:27:03.934Z";
    expect(labels([halt({ priorPhase: null, warning: null }, at)])).toEqual([
      "halted",
    ]);
    expect(
      labels([
        halt({ priorPhase: null, warning: null }, at),
        request("follow-up", at, "someone-else"),
      ]),
    ).toEqual(["halted", "follow-up"]);
    expect(
      labels([
        halt({ priorPhase: null, warning: null }, at),
        comment("A plain note", { id: "n", author: actor, created_at: at }),
      ]),
    ).toEqual(["halted", "comment"]);
  });
});

describe("readable recorded plans", () => {
  it("retains complete saved steps, targets, rationale, risks, and execution context beyond old preview limits", () => {
    const description = "A complete recorded step. ".repeat(40);
    const event = parseTimelineComment(
      comment(
        "workgraph-plan plan " +
          JSON.stringify({
            summary: "A plan",
            workflowRunId: "run",
            executionId: "execution",
            steps: [
              {
                description,
                targets: ["src/lib.rs"],
                rationale: "Protect callers",
              },
            ],
            risks: ["Compatibility"],
            acceptanceCriteria: "Regression tests pass",
          }),
      ),
    );
    expect(event.plan?.steps[0]?.description).toBe(description);
    expect(event.plan?.steps[0]?.targets).toEqual(["src/lib.rs"]);
    expect(event.plan?.steps[0]?.rationale).toBe("Protect callers");
    expect(event.plan?.acceptanceCriteria).toBe("Regression tests pass");
    expect(event).toMatchObject({
      id: "c1",
      workflowRunId: "run",
      executionId: "execution",
      plan: { truncated: false },
    });
  });
  it("marks upstream truncation and tolerates malformed steps", () => {
    const event = parseTimelineComment(
      comment(
        'workgraph-plan plan {"steps":[null, {"description":"Fix...[truncated]"}],"risks":[],"foldedSteps":3}',
      ),
    );
    expect(event.plan).toMatchObject({
      steps: [
        { description: "Fix...[truncated]", targets: [], rationale: null },
      ],
      truncated: true,
      foldedSteps: 3,
    });
  });
});

describe("pull request review events", () => {
  const findings =
    "## PR Review\n\n#### [HIGH] Missing test\n- **File:** a.ts:3";

  it("reads a review's findings as a comment Activity can render", () => {
    const event = parseTimelineComment(
      comment(
        `pwui-review result ${JSON.stringify({ prUrl: "https://github.com/o/r/pull/7", skills: ["review"], findings })}`,
        { author: "pi-workgraph-ui-review" },
      ),
    );
    expect(event).toEqual({
      id: "c1",
      at: AT,
      kind: "comment",
      label: "pr-review",
      actor: "pi-workgraph-ui-review",
      detail: findings,
    });
  });

  // Findings are the whole point of the event; the 400-character cap that
  // suits a verdict line would cut a review off after its heading.
  it("does not cut findings down to a summary", () => {
    const long = "x".repeat(20_000);
    const event = parseTimelineComment(
      comment(`pwui-review result ${JSON.stringify({ findings: long })}`),
    );
    expect(event.detail).toHaveLength(20_000);
  });

  it("reads why a review did not finish", () => {
    const event = parseTimelineComment(
      comment(
        `pwui-review failed ${JSON.stringify({ reason: "pi exited with code 1." })}`,
      ),
    );
    expect(event.label).toBe("pr-review-failed");
    expect(event.kind).toBe("comment");
    expect(event.detail).toBe("pi exited with code 1.");
  });

  it("still says something when the payload is unreadable", () => {
    expect(
      parseTimelineComment(comment("pwui-review failed {oops")).detail,
    ).toBe("The review did not finish.");
    expect(
      parseTimelineComment(comment("pwui-review result raw text")).detail,
    ).toBe("raw text");
  });

  it("reads what the Merge button did", () => {
    const merged = (payload: Record<string, unknown>) =>
      parseTimelineComment(
        comment(`pwui-review merged ${JSON.stringify(payload)}`),
      );
    expect(
      merged({ method: "squash", approved: true, merged: true }),
    ).toMatchObject({
      kind: "comment",
      label: "pr-merge",
      detail: "Approved and merged on GitHub. Merge method: squash.",
    });
    expect(
      merged({ method: "rebase", approved: false, merged: true }).detail,
    ).toBe("Merged on GitHub. Merge method: rebase.");
    // A merge queue takes the merge and does it later.
    expect(
      merged({ method: "squash", approved: true, merged: false }),
    ).toMatchObject({
      label: "pr-merge-pending",
      detail:
        "GitHub took the merge and did not do it yet. Merge method: squash.",
    });
  });

  it("leaves a human comment that merely mentions the prefix alone", () => {
    const event = parseTimelineComment(comment("I ran pwui-review by hand"));
    expect(event.label).toBe("comment");
  });
});

describe("outcome records", () => {
  const record = (payload: Record<string, unknown>) =>
    parseTimelineComment(
      comment(`workgraph-outcome outcome ${JSON.stringify(payload)}`, {
        author: "pi-workgraph-ui@host",
      }),
    );

  it("reads the record as an entry of its own, with its summary", () => {
    expect(
      record({
        outcome: "needed_fixes",
        fixRounds: 2,
        summary: "PR #7 merged with 3 commits after delivery, in 2 rounds.",
        actor: "pi-workgraph-ui@host",
        workflowRunId: "run-1",
      }),
    ).toEqual({
      id: "c1",
      at: AT,
      kind: "comment",
      label: "outcome",
      actor: "pi-workgraph-ui@host",
      detail: "PR #7 merged with 3 commits after delivery, in 2 rounds.",
      outcome: "needed_fixes:2",
    });
  });

  it("names the reporter that the record names", () => {
    expect(
      record({ outcome: "clean", summary: "s", actor: "garen" }).actor,
    ).toBe("garen");
  });

  // Rounds belong to needed_fixes only.
  it("keeps the outcome word when the rounds do not belong to it", () => {
    expect(
      record({ outcome: "clean", fixRounds: 0, summary: "s" }).outcome,
    ).toBe("clean");
  });

  it("still shows a record whose outcome it does not know", () => {
    const event = record({ outcome: "great", summary: "All good." });
    expect(event.label).toBe("outcome");
    expect(event.detail).toBe("All good.");
    expect(event.outcome).toBeUndefined();
  });
});

describe("proof records", () => {
  const RUN = "workgraph-run/9192777f";
  const COMMAND = "pnpm run test";
  // The sha256 of the command text, as a receipt of a real run named it.
  const DIGEST =
    "2a1ef8558b98b3fe186177584ee3289c03c4424569ffb88579f4c782bcb50483";

  const bar = (value: Record<string, unknown>) =>
    comment(
      `workgraph-lease bar-frozen ${JSON.stringify({ workflowRunId: RUN, bar: value })}`,
    );
  const proof = (record: string, payload: Record<string, unknown>) =>
    comment(
      `workgraph-proof ${record} ${JSON.stringify({ workflowRunId: RUN, attempt: 1, ...payload })}`,
    );
  const receipt = (over: Record<string, unknown> = {}) => ({
    tree: "701ac27",
    commandDigest: DIGEST,
    exitCode: 0,
    timedOut: false,
    passed: true,
    startedAt: "2026-12-14T16:03:17.691Z",
    endedAt: "2026-12-14T16:05:37.709Z",
    log: {
      path: "/repo/.workgraph/proof/issue/1.log",
      bytes: 28,
      sha256: "bab6",
      tail: " Tests  141 passed (141)\nDone\n",
    },
    ...over,
  });

  it("reads a gate result", () => {
    const event = parseTimelineComment(
      proof("gate", {
        gate: "scope",
        mode: "enforce",
        result: "not-applicable",
        blocked: false,
        wouldBlock: false,
        reason: "no plan was approved at the plan gate",
        tree: "701ac27",
      }),
    );
    expect(event).toMatchObject({
      kind: "proof",
      label: "gate",
      workflowRunId: RUN,
      proof: {
        record: "gate",
        gate: "scope",
        result: "not-applicable",
        blocked: false,
        wouldBlock: false,
        reason: "no plan was approved at the plan gate",
        attempt: 1,
      },
    });
    // The payload as it was written stays available for Diagnostics.
    expect(event.diagnostics).toContain('"gate":"scope"');
  });

  it("reads a check run: its command, how long it ran, the end of its log", () => {
    const [, event] = buildTimeline([
      bar({ riskTier: "medium", check: { command: COMMAND } }),
      proof("receipt", receipt()),
    ]);
    expect(event).toMatchObject({
      kind: "proof",
      label: "receipt",
      proof: {
        record: "receipt",
        passed: true,
        reason: null,
        command: COMMAND,
        durationMs: 140_018,
        logTail: " Tests  141 passed (141)\nDone",
        attempt: 1,
      },
    });
  });

  // A receipt has only the digest of its command.
  it("names no command when the trail does not have its text", () => {
    const [, event] = buildTimeline([
      bar({ check: { command: "npm test" } }),
      proof("receipt", receipt()),
    ]);
    expect(event?.proof).toMatchObject({ record: "receipt", command: null });
    expect(
      parseTimelineComment(proof("receipt", receipt())).proof,
    ).toMatchObject({ command: null });
  });

  it("reads the check run on the code that the work started from", () => {
    const event = parseTimelineComment(
      proof(
        "base-receipt",
        receipt({
          passed: false,
          exitCode: 127,
          reason: "exited 127",
          setupDigest: "9db3",
        }),
      ),
    );
    expect(event.proof).toMatchObject({
      record: "base-receipt",
      passed: false,
      reason: "exited 127",
    });
  });

  it("shows the end of a log as plain text", () => {
    const tail = (log: Record<string, unknown>) => {
      const read = parseTimelineComment(proof("receipt", receipt({ log })));
      return read.proof?.record === "receipt" ? read.proof.logTail : undefined;
    };
    // The color codes of a terminal, and a carriage return.
    const colored =
      "\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[31m7 failed\u001b[39m\u001b[22m\r\n\n";
    expect(tail({ bytes: Buffer.byteLength(colored), tail: colored })).toBe(
      " Test Files  7 failed",
    );
    // A log longer than its tail starts the tail in the middle of a line.
    expect(
      tail({ bytes: 105_545, tail: "es  5 failed\n Tests  50 failed\n" }),
    ).toBe("…es  5 failed\n Tests  50 failed");
    // Only the last lines.
    const long = Array.from({ length: 30 }, (_, n) => `line ${n}`).join("\n");
    expect(tail({ bytes: long.length, tail: long })?.split("\n")).toHaveLength(
      12,
    );
    expect(tail({ bytes: 0, tail: " \n" })).toBeNull();
    expect(tail({})).toBeNull();
  });

  it("gives no duration when the times cannot be read", () => {
    const event = parseTimelineComment(
      proof("receipt", receipt({ startedAt: "soon", endedAt: undefined })),
    );
    expect(event.proof).toMatchObject({ durationMs: null });
  });

  it("reads the record that the work was accepted", () => {
    const event = parseTimelineComment(
      proof("stamp", {
        tree: "701ac27",
        gates: { check: "pass", scope: "not-applicable", review: 7 },
        check: "passed",
      }),
    );
    expect(event).toMatchObject({
      kind: "proof",
      label: "stamp",
      proof: {
        record: "stamp",
        gates: { check: "pass", scope: "not-applicable" },
      },
    });
  });

  // The text of a record that cannot be read must stay visible.
  it("keeps a record that it cannot read as a comment", () => {
    for (const text of [
      "workgraph-proof gate {not valid json",
      'workgraph-proof gate {"gate":"scope"}',
      'workgraph-proof receipt {"passed":"yes"}',
      'workgraph-proof later-record {"a":1}',
    ]) {
      const event = parseTimelineComment(comment(text));
      expect(event.kind).toBe("comment");
      expect(event.detail).toBe(text);
    }
  });

  it("says what a run is held to, in place of the frozen bar as JSON", () => {
    const detail = (value: Record<string, unknown>) =>
      parseTimelineComment(bar(value)).detail;
    expect(detail({ riskTier: "medium", check: { command: COMMAND } })).toBe(
      "Check: `pnpm run test` · risk medium",
    );
    expect(detail({ riskTier: "low", checkWaiver: "docs only" })).toBe(
      "No check: docs only · risk low",
    );
    expect(detail({})).toBe("No check");
  });

  // pi-workgraph keeps the first 500 characters of the report.
  it("keeps the report of an agent whole", () => {
    const report = `I added the backfill. ${"x".repeat(470)}…`;
    const event = parseTimelineComment(
      comment(
        `workgraph-lease run-completed ${JSON.stringify({ role: "implementer", outcome: "success", evidence: [report, "upstream ledger"] })}`,
      ),
    );
    expect(event.detail).toBe(report);
  });
});
