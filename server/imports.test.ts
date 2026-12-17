import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  REVIEW_QUEUE_KEY,
  SOURCE_KEY,
  SOURCE_REF_KEY,
  SOURCE_URL_KEY,
} from "../shared/source.ts";
import { setGhRunner } from "./github.ts";
import {
  importUrlsFrom,
  ingestItems,
  MAX_IMPORT_URLS,
  runImport,
  type IngestDeps,
  type SourceItem,
} from "./imports.ts";
import { followUpIssue } from "./issueControl.ts";
import type { RegistryEntry } from "./registry.ts";
import { deleteIssue, hasWorkspace, listIssues, patchIssue } from "./store.ts";
import { scratch, seed, stored, type Scratch } from "./testStore.ts";
import { HttpError } from "./workgraph.ts";

/** A watched repo with NO work store yet — the state every repo starts in. */
let ENTRY: RegistryEntry;

function item(overrides: Partial<SourceItem> = {}): SourceItem {
  return {
    source: "linear",
    ref: "linear:ENG-1",
    url: "https://linear.app/acme/issue/ENG-1",
    title: "ENG-1: fix the thing",
    body: "the thing is broken",
    ...overrides,
  };
}

let sandbox: Scratch;
let refreshed: string[];
let deps: IngestDeps;

beforeEach(() => {
  sandbox = scratch();
  ENTRY = { id: "proj-1", name: "proj", path: sandbox.repo("proj") };
  refreshed = [];
  deps = { store: { refresh: (id) => refreshed.push(id) } };
});

afterEach(() => {
  sandbox.cleanup();
});

describe("ingestItems", () => {
  // There is no draft step: asking for a link is asking for the work.
  it("creates an issue that is ready from its first moment, with where it came from", async () => {
    const outcome = await ingestItems(ENTRY, [item()], deps);

    expect(outcome.created).toHaveLength(1);
    expect(outcome.skipped).toEqual([]);

    const card = stored(ENTRY.path, outcome.created[0]!.id);
    expect(card.title).toBe("ENG-1: fix the thing");
    // Description carries the link first, then the body.
    expect(card.description).toMatch(
      /^Imported from https:\/\/linear\.app\/acme\/issue\/ENG-1\n/,
    );
    expect(card.description).toContain("the thing is broken");
    // Provenance, and what an approval would have written: the coordinator
    // can pick this up without anyone approving it.
    expect(card.metadata).toEqual({
      [SOURCE_KEY]: "linear",
      [SOURCE_REF_KEY]: "linear:ENG-1",
      [SOURCE_URL_KEY]: "https://linear.app/acme/issue/ENG-1",
      workgraph_lifecycle_version: 1,
      workgraph_phase: "ready",
      workgraph_halted: false,
      workgraph_plan_approved: false,
      workgraph_delivery: "manual",
      workgraph_workflow_class: "planned",
    });
    expect(card.status).toBe("open");
    expect(outcome.created[0]!.phase).toBe("ready");
    expect(outcome.created[0]!.workflowClass).toBe("planned");
    expect(refreshed).toEqual(["proj-1"]);
  });

  it("writes the repo's check on each issue it starts, in the same insert", async () => {
    const asked: unknown[] = [];
    const outcome = await ingestItems(
      ENTRY,
      [item(), item({ ref: "linear:ENG-2" })],
      {
        ...deps,
        check: async (entry, tier) => {
          asked.push([entry.id, tier]);
          return { workgraph_check: "npm run test", pwui_check_auto: true };
        },
      },
    );
    // Asked once for the batch, at the tier the class implies.
    expect(asked).toEqual([["proj-1", undefined]]);
    for (const created of outcome.created)
      expect(stored(ENTRY.path, created.id).metadata).toMatchObject({
        workgraph_check: "npm run test",
        pwui_check_auto: true,
        workgraph_phase: "ready",
      });
  });

  // Work that could only stop at the check gate is refused before any of
  // it exists, so nothing has to be cleaned up.
  it("imports nothing when the repo's check refuses the work", async () => {
    const refusing: IngestDeps = {
      ...deps,
      check: async () => {
        throw new HttpError(409, "proj has no check command");
      },
    };
    await expect(ingestItems(ENTRY, [item()], refusing)).rejects.toThrow(
      "proj has no check command",
    );
    expect(listIssues(ENTRY.path) ?? []).toEqual([]);
    expect(refreshed).toEqual([]);
  });

  it("asks for no check when every link is a pull request or already here", async () => {
    await ingestItems(ENTRY, [item()], deps);
    let asked = 0;
    const counting: IngestDeps = {
      ...deps,
      check: async () => {
        asked += 1;
        return {};
      },
    };
    const pr = item({
      source: "github",
      ref: "github-pr:acme/site#7",
      url: "https://github.com/acme/site/pull/7",
      title: "Review PR #7: fix login",
      reviewQueue: true,
    });
    await ingestItems(ENTRY, [item(), pr], counting);
    expect(asked).toBe(0);
  });

  // The first import into a repo is what gives it a work store at all.
  it("initializes the repo's work store on its first import", async () => {
    expect(hasWorkspace(ENTRY.path)).toBe(false);
    await ingestItems(ENTRY, [item()], deps);
    expect(hasWorkspace(ENTRY.path)).toBe(true);
    expect(
      await fs.readFile(
        path.join(ENTRY.path, ".workgraph", ".gitignore"),
        "utf8",
      ),
    ).toContain("workgraph.db");
  });

  // Low priority work skips its plan; everything else, and anything triage
  // has no verdict for, is planned.
  it("lets triage skip the plan for low priority issues, in one session", async () => {
    const asked: string[][] = [];
    const withTriage: IngestDeps = {
      ...deps,
      triage: {
        chances: async (works) => {
          asked.push(works.map((work) => `${work.repo}:${work.title}`));
          return new Map([
            ["linear:LOW", 0.9],
            ["linear:HIGH", 0.1],
          ]);
        },
      },
    };
    const pr = item({
      source: "github",
      ref: "github-pr:acme/site#7",
      url: "https://github.com/acme/site/pull/7",
      title: "Review PR #7",
      reviewQueue: true,
    });
    const outcome = await ingestItems(
      ENTRY,
      [
        item({ ref: "linear:LOW", title: "check the PR" }),
        item({ ref: "linear:HIGH", title: "redo the cache" }),
        item({ ref: "linear:NONE", title: "no verdict" }),
        pr,
      ],
      withTriage,
    );
    // One session, for the issues only.
    expect(asked).toEqual([
      ["proj:check the PR", "proj:redo the cache", "proj:no verdict"],
    ]);
    expect(outcome.created.map((card) => card.workflowClass)).toEqual([
      "reviewed",
      "planned",
      "planned",
      null,
    ]);
    expect(stored(ENTRY.path, outcome.created[0]!.id).metadata).toMatchObject({
      pwui_triage: "low",
      pwui_triage_low: 0.9,
      workgraph_phase: "ready",
    });
    expect(
      stored(ENTRY.path, outcome.created[2]!.id).metadata.pwui_triage,
    ).toBeUndefined();
  });

  it("marks review-queue items and does not start them as work", async () => {
    const pr = item({
      source: "github",
      ref: "github-pr:acme/site#7",
      url: "https://github.com/acme/site/pull/7",
      title: "Review PR #7: fix login",
      reviewQueue: true,
    });
    const outcome = await ingestItems(ENTRY, [pr], deps);

    expect(outcome.created).toHaveLength(1);
    const card = stored(ENTRY.path, outcome.created[0]!.id);
    expect(card.metadata[REVIEW_QUEUE_KEY]).toBe("1");
    // A plain row: nothing a coordinator dispatches on.
    expect(card.metadata.workgraph_phase).toBeUndefined();
    expect(outcome.created[0]!.legacy).toBe(true);
  });

  it("recognizes an older Slack card keyed by its reply timestamp when importing the parent", async () => {
    const url = "https://example.slack.com/archives/C0123/p1700000000000001";
    const existing = seed(ENTRY.path, {
      title: "Earlier import",
      metadata: {
        [SOURCE_KEY]: "slack",
        [SOURCE_URL_KEY]:
          url.replace("000001", "000002") + "?thread_ts=1700000000.000001",
        [SOURCE_REF_KEY]: "slack:C0123/p1700000000000002",
      },
    });
    const ref = "slack:C0123/p1700000000000001";
    const outcome = await ingestItems(
      ENTRY,
      [item({ url, source: "slack", ref })],
      deps,
    );
    expect(outcome.created).toEqual([]);
    expect(outcome.existing).toEqual([{ ref, id: existing }]);
  });

  it("bounds an oversized body and says so", async () => {
    const outcome = await ingestItems(
      ENTRY,
      [item({ ref: "linear:ENG-2", body: "x".repeat(20_000) })],
      deps,
    );
    expect(outcome.created).toHaveLength(1);
    const desc = stored(ENTRY.path, outcome.created[0]!.id).description!;
    expect(desc.length).toBeLessThan(11_000);
    expect(desc).toContain("[truncated at");
  });

  it("writes nothing and refreshes nothing when everything was a skip", async () => {
    await ingestItems(ENTRY, [item()], deps);
    refreshed.length = 0;
    await ingestItems(ENTRY, [item()], deps);
    expect(refreshed).toEqual([]);
    expect(listIssues(ENTRY.path)).toHaveLength(1);
  });
});

/**
 * The message a human actually reads when a paste is refused. Composed in
 * runImport from the three adapters' describe* functions, so this is the only
 * place the composition — and its ordering — is exercised end to end.
 */
describe("runImport: refusing a URL", () => {
  const env = { linearApiKey: null };

  async function reason(url: string): Promise<string> {
    try {
      await runImport(ENTRY, url, deps, env);
    } catch (e) {
      return (e as HttpError).message;
    }
    throw new Error("expected runImport to reject");
  }

  it("names the Linear page instead of denying the host", async () => {
    const message = await reason(
      "https://linear.app/workos/settings/account/security/api-keys/14b331ba",
    );
    expect(message).toContain("Linear settings page");
    expect(message).not.toContain("Not a Linear, GitHub, or Slack URL");
  });

  it("names a GitHub repository root", async () => {
    expect(await reason("https://github.com/owner/repo")).toContain(
      "repository root",
    );
  });

  it("names a Slack channel link with no message", async () => {
    expect(await reason("https://acme.slack.com/archives/C0123ABCD")).toContain(
      "no message",
    );
  });

  it("still falls back to the generic message for a foreign host", async () => {
    for (const url of ["https://gitlab.com/o/r/issues/1", "nonsense", ""]) {
      expect(await reason(url)).toBe(
        "Not a Linear, GitHub, or Slack URL — paste an issue, PR, project, or message link",
      );
    }
  });

  it("keeps the 400 status every one of these paths had before", async () => {
    for (const url of [
      "https://linear.app/workos/inbox",
      "https://github.com/owner/repo",
      "https://gitlab.com/o/r/issues/1",
    ]) {
      try {
        await runImport(ENTRY, url, deps, env);
        throw new Error("expected a rejection");
      } catch (e) {
        expect(e).toBeInstanceOf(HttpError);
        expect((e as HttpError).status).toBe(400);
      }
    }
  });
});

/**
 * This server keeps no list of what it imported. The repo's store is the only
 * record: a draft carries the ref it came from, and that is all a repeat is
 * checked against. Remembering what was thrown away on purpose is the job of
 * whoever decides to ask again.
 */
describe("ingestItems: instructions", () => {
  const pull = (number: number): SourceItem =>
    item({
      source: "github",
      ref: `github-pr:acme/site#${number}`,
      url: `https://github.com/acme/site/pull/${number}`,
      title: `Review PR #${number}: fix login`,
      reviewQueue: true,
    });
  const ASK = "Review it, fix what is wrong, then merge and say thanks.";

  /** The follow-up a card's own Follow up button sends, with no worker to
   * stop. */
  const realFollowUp: NonNullable<IngestDeps["followUp"]> = async (
    entry,
    id,
    text,
  ) => {
    await followUpIssue(entry.path, id, text, async () => ({ warning: null }));
  };

  it("starts each new pull request card on the instructions", async () => {
    const outcome = await ingestItems(
      ENTRY,
      [pull(7), pull(8)],
      {
        ...deps,
        followUp: realFollowUp,
      },
      { instructions: `  ${ASK}  ` },
    );

    expect(outcome.started).toEqual(outcome.created.map((card) => card.id));
    expect(outcome.notes).toEqual([]);
    for (const card of outcome.created) {
      const row = stored(ENTRY.path, card.id);
      // Ordinary work now: a coordinator claims it, and every step it takes
      // shows on the board.
      expect(row.metadata.workgraph_phase).toBe("ready");
      expect(row.metadata.workgraph_followup_instructions).toBe(ASK);
      expect(row.description).toContain(ASK);
      expect(row.description).toContain("Existing pull request: https://");
    }
    expect(refreshed).toEqual(["proj-1"]);
  });

  // The board reviews a plain review card on its own. A card that is about
  // to be given instructions must not look like one, even for a moment.
  it("never leaves the card a plain review card on the way", async () => {
    let seenBeforeFollowUp: unknown;
    await ingestItems(
      ENTRY,
      [pull(7)],
      {
        ...deps,
        followUp: async (entry, id) => {
          seenBeforeFollowUp = stored(entry.path, id).metadata
            .workgraph_followup_at;
        },
      },
      { instructions: ASK },
    );
    expect(typeof seenBeforeFollowUp).toBe("string");
  });

  it("leaves a card as a review card when it could not be started, and says so", async () => {
    const outcome = await ingestItems(
      ENTRY,
      [pull(7)],
      {
        ...deps,
        followUp: async () => {
          throw new HttpError(409, "The issue changed. Refresh and try again.");
        },
      },
      { instructions: ASK },
    );

    const id = outcome.created[0]!.id;
    expect(outcome.started).toEqual([]);
    expect(outcome.notes).toEqual([
      `Could not start ${id} on the instructions: The issue changed. Refresh and try again.`,
    ]);
    const row = stored(ENTRY.path, id);
    expect(row.metadata.workgraph_followup_at).toBeUndefined();
    expect(row.metadata[REVIEW_QUEUE_KEY]).toBe("1");
  });

  it("gives the instructions to pull requests only, and says so", async () => {
    const calls: string[] = [];
    const outcome = await ingestItems(
      ENTRY,
      [item(), pull(7)],
      {
        ...deps,
        followUp: async (_entry, id) => {
          calls.push(id);
        },
      },
      { instructions: ASK },
    );

    const [issue, card] = outcome.created;
    expect(calls).toEqual([card!.id]);
    // The issue runs, on its own text.
    const row = stored(ENTRY.path, issue!.id);
    expect(row.metadata.workgraph_phase).toBe("ready");
    expect(row.description).not.toContain(ASK);
    expect(outcome.notes).toEqual([
      "The instructions went to the pull request cards only. The imported issues run on their own text",
    ]);
  });

  // Sending a request twice must not restart a run, so a card that already
  // exists is only pointed at.
  it("does not touch a card that already exists, and names it", async () => {
    const first = await ingestItems(ENTRY, [pull(7)], deps);
    const calls: string[] = [];
    const again = await ingestItems(
      ENTRY,
      [pull(7)],
      {
        ...deps,
        followUp: async (_entry, id) => {
          calls.push(id);
        },
      },
      { instructions: ASK },
    );

    expect(calls).toEqual([]);
    expect(again.created).toEqual([]);
    expect(again.existing).toEqual([
      { ref: "github-pr:acme/site#7", id: first.created[0]!.id },
    ]);
    expect(again.notes).toEqual([
      "Links that already had a card were not given the instructions. Send those cards a follow-up instead",
    ]);
  });

  it("says so when this server cannot start work from an import", async () => {
    const outcome = await ingestItems(ENTRY, [pull(7)], deps, {
      instructions: ASK,
    });
    expect(outcome.started).toEqual([]);
    expect(outcome.notes).toEqual([
      "The instructions were not used: this server cannot start work from an import",
    ]);
    // And the card is the review card it always was.
    expect(
      stored(ENTRY.path, outcome.created[0]!.id).metadata.workgraph_followup_at,
    ).toBeUndefined();
  });

  it("starts nothing when the request carries no instructions", async () => {
    const calls: string[] = [];
    const outcome = await ingestItems(ENTRY, [pull(7)], {
      ...deps,
      followUp: async (_entry, id) => {
        calls.push(id);
      },
    });
    expect(calls).toEqual([]);
    expect(outcome.started).toEqual([]);
    expect(outcome.existing).toEqual([]);
    expect(outcome.notes).toEqual([]);
  });
});

describe("ingestItems: what counts as already imported", () => {
  it("skips a link that already has a card in the repo", async () => {
    await ingestItems(ENTRY, [item()], deps);
    const again = await ingestItems(ENTRY, [item()], deps);
    expect(again.created).toEqual([]);
    expect(again.skipped).toEqual(["linear:ENG-1"]);
  });

  // A script that posts the same link every hour must not pile up cards, and
  // must not reopen work that was finished.
  it("still skips once the card is closed", async () => {
    const [draft] = (await ingestItems(ENTRY, [item()], deps)).created;
    patchIssue(ENTRY.path, draft!.id, { fields: { status: "closed" } });

    const again = await ingestItems(ENTRY, [item()], deps);
    expect(again.created).toEqual([]);
    expect(again.skipped).toEqual(["linear:ENG-1"]);
  });

  // The whole point of keeping no list: nothing here remembers a deleted
  // draft, so asking for it again simply works.
  it("imports a link again once its card was deleted", async () => {
    const [draft] = (await ingestItems(ENTRY, [item()], deps)).created;
    deleteIssue(ENTRY.path, draft!.id);

    const again = await ingestItems(ENTRY, [item()], deps);
    expect(again.skipped).toEqual([]);
    expect(again.created).toHaveLength(1);
  });

  // Nothing is cached between requests, so a card that some other writer put
  // in the store — a coordinator, another tool — counts from the moment it
  // exists.
  it("recognizes a card it did not create itself", async () => {
    seed(ENTRY.path, {
      title: "made elsewhere",
      metadata: { [SOURCE_REF_KEY]: "linear:ENG-1" },
    });

    const outcome = await ingestItems(ENTRY, [item()], deps);
    expect(outcome.created).toEqual([]);
    expect(outcome.skipped).toEqual(["linear:ENG-1"]);
  });

  it("keeps repos apart: a card in one repo says nothing about another", async () => {
    await ingestItems(ENTRY, [item()], deps);
    const other: RegistryEntry = {
      id: "proj-2",
      name: "other",
      path: sandbox.repo("other"),
    };

    const outcome = await ingestItems(other, [item()], deps);
    expect(outcome.created).toHaveLength(1);
  });

  it("creates one card when a single request lists the same link twice", async () => {
    const outcome = await ingestItems(ENTRY, [item(), item()], deps);
    expect(outcome.created).toHaveLength(1);
    expect(outcome.skipped).toEqual(["linear:ENG-1"]);
  });

  // There used to be an imports.json beside the registry. An import now
  // touches the repo's store and nothing else.
  it("writes nothing outside the repo's store", async () => {
    const configDir = path.join(sandbox.root, "config");
    const saved = process.env.PWUI_CONFIG_DIR;
    process.env.PWUI_CONFIG_DIR = configDir;
    try {
      await ingestItems(ENTRY, [item()], deps);
    } finally {
      if (saved === undefined) delete process.env.PWUI_CONFIG_DIR;
      else process.env.PWUI_CONFIG_DIR = saved;
    }
    await expect(fs.stat(configDir)).rejects.toThrow();
    expect(await fs.readdir(ENTRY.path)).toEqual([".workgraph"]);
  });
});

/**
 * A skip is the safe answer to a repeat. `force` is how someone who really
 * does want a second card says so — and the skip is the property that must
 * not regress, because the caller is as likely to be a script as a human.
 */
describe("ingestItems: force", () => {
  it("creates a second card for a link that already has one", async () => {
    await ingestItems(ENTRY, [item()], deps);
    expect((await ingestItems(ENTRY, [item()], deps)).skipped).toEqual([
      "linear:ENG-1",
    ]);

    const forced = await ingestItems(ENTRY, [item()], deps, { force: true });
    expect(forced.skipped).toEqual([]);
    expect(forced.created).toHaveLength(1);
    expect(listIssues(ENTRY.path)).toHaveLength(2);
  });

  it("is opt-in, never the default", async () => {
    await ingestItems(ENTRY, [item()], deps);
    for (const opts of [undefined, {}, { force: false }]) {
      const outcome = await ingestItems(
        ENTRY,
        [item()],
        deps,
        opts as { force?: boolean } | undefined,
      );
      expect(outcome.created).toEqual([]);
      expect(outcome.skipped).toEqual(["linear:ENG-1"]);
    }
  });

  it("starts a forced import like any other issue", async () => {
    await ingestItems(ENTRY, [item()], deps);
    const forced = await ingestItems(ENTRY, [item()], deps, { force: true });
    expect(forced.created).toHaveLength(1);
    expect(forced.created[0]!.phase).toBe("ready");
  });

  it("forces only the links in this request", async () => {
    await ingestItems(
      ENTRY,
      [
        item(),
        item({ ref: "linear:ENG-2", url: "https://linear.app/a/i/E-2" }),
      ],
      deps,
    );
    const forced = await ingestItems(ENTRY, [item()], deps, { force: true });
    expect(forced.created).toHaveLength(1);
    expect(
      (await ingestItems(ENTRY, [item({ ref: "linear:ENG-2" })], deps)).skipped,
    ).toEqual(["linear:ENG-2"]);
  });
});

describe("runImport: force", () => {
  const env = { linearApiKey: null };
  const ISSUE_URL = "https://github.com/acme/site/issues/12";

  it("passes force through and says so in the notes", async () => {
    const restore = setGhRunner(async () =>
      JSON.stringify({
        number: 12,
        title: "fix login",
        body: null,
        comments: 0,
        html_url: ISSUE_URL,
      }),
    );
    try {
      const first = await runImport(ENTRY, ISSUE_URL, deps, env);
      expect(first.created).toHaveLength(1);
      expect(first.notes).toEqual([]);

      const skipped = await runImport(ENTRY, ISSUE_URL, deps, env);
      expect(skipped.created).toEqual([]);
      expect(skipped.skipped).toEqual(["github:acme/site#12"]);

      const forced = await runImport(ENTRY, ISSUE_URL, deps, env, {
        force: true,
      });
      expect(forced.created).toHaveLength(1);
      expect(forced.skipped).toEqual([]);
      expect(forced.notes.join(" ")).toContain("Re-imported on request");
    } finally {
      setGhRunner(restore);
    }
  });
});

/**
 * Several links in one request. This is how an outside tool brings in a
 * repo's worth of issues: it decides which links, this imports them together.
 */
describe("runImport: several links at once", () => {
  const env = { linearApiKey: null };
  const issue = (n: number) => `https://github.com/acme/site/issues/${n}`;

  /** A gh that knows every issue except the ones listed as missing. */
  function installGh(missing: number[] = []): string[][] {
    const calls: string[][] = [];
    const restore = setGhRunner(async (_cwd, args) => {
      calls.push(args);
      const number = Number(args[3]!.split("/").pop());
      if (missing.includes(number)) {
        throw Object.assign(new Error("gh issue view failed"), {
          stderr: "GraphQL: Could not resolve to an Issue",
        });
      }
      return JSON.stringify({
        number,
        title: `issue ${number}`,
        body: null,
        html_url: issue(number),
        comments: 0,
      });
    });
    restores.push(() => setGhRunner(restore));
    return calls;
  }

  const restores: (() => void)[] = [];
  afterEach(() => {
    for (const restore of restores.splice(0)) restore();
  });

  it("imports them together, in the order given", async () => {
    installGh();
    const result = await runImport(
      ENTRY,
      [issue(1), issue(2), issue(3)],
      deps,
      env,
    );

    expect(result.created.map((draft) => draft.title)).toEqual([
      "issue 1",
      "issue 2",
      "issue 3",
    ]);
    expect(result.source).toBe("github");
    expect(result.created.every((card) => card.phase === "ready")).toBe(true);
    expect(refreshed).toEqual(["proj-1"]);
  });

  it("reports which links already had a card and imports the rest", async () => {
    installGh();
    await runImport(ENTRY, issue(2), deps, env);

    const result = await runImport(
      ENTRY,
      [issue(1), issue(2), issue(3)],
      deps,
      env,
    );

    expect(result.created.map((draft) => draft.title)).toEqual([
      "issue 1",
      "issue 3",
    ]);
    expect(result.skipped).toEqual(["github:acme/site#2"]);
  });

  // Every link is resolved before anything is created, so a failed request
  // left nothing behind and can simply be sent again.
  it("creates nothing when one link cannot be resolved, and names it", async () => {
    installGh([2]);

    await expect(
      runImport(ENTRY, [issue(1), issue(2), issue(3)], deps, env),
    ).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining(issue(2)),
    });

    expect(listIssues(ENTRY.path)).toBeNull();
  });

  it("refuses the whole request for one link that is not importable", async () => {
    installGh();
    await expect(
      runImport(
        ENTRY,
        [issue(1), "https://github.com/acme/site/pulls"],
        deps,
        env,
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(listIssues(ENTRY.path)).toBeNull();
  });

  it("mixes sources and says each degradation once", async () => {
    installGh();
    const result = await runImport(
      ENTRY,
      [
        "https://linear.app/acme/issue/ENG-1",
        "https://linear.app/acme/issue/ENG-2",
        issue(1),
      ],
      deps,
      env,
    );

    expect(result.created).toHaveLength(3);
    expect(result.source).toBe("linear");
    expect(result.notes).toEqual([
      "LINEAR_API_KEY not set — imported the link only; the run has to read the issue from its URL",
    ]);
  });
});

describe("importUrlsFrom", () => {
  it("reads one link or several, trimmed", () => {
    expect(importUrlsFrom({ url: " https://x.test/1 " })).toEqual([
      "https://x.test/1",
    ]);
    expect(
      importUrlsFrom({ urls: ["https://x.test/1", " https://x.test/2"] }),
    ).toEqual(["https://x.test/1", "https://x.test/2"]);
  });

  it("drops a link listed twice, keeping the order", () => {
    expect(
      importUrlsFrom({
        urls: ["https://x.test/2", "https://x.test/1", "https://x.test/2"],
      }),
    ).toEqual(["https://x.test/2", "https://x.test/1"]);
  });

  it.each([
    ["nothing", {}],
    ["an empty link", { url: "  " }],
    ["a link that is not text", { url: 7 }],
    ["both forms", { url: "https://x.test/1", urls: ["https://x.test/2"] }],
    ["an empty list", { urls: [] }],
    ["a list that is not a list", { urls: "https://x.test/1" }],
    ["a list with a blank in it", { urls: ["https://x.test/1", ""] }],
    [
      "more links than one request may carry",
      {
        urls: Array.from(
          { length: MAX_IMPORT_URLS + 1 },
          (_, i) => `https://x.test/${i}`,
        ),
      },
    ],
  ])("refuses %s", (_what, input) => {
    expect(() => importUrlsFrom(input)).toThrow(HttpError);
  });
});
