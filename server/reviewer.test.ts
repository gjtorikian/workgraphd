import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { SpawnOptions } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REVIEW_AT_KEY,
  REVIEW_PREFIX,
  REVIEW_STATE_KEY,
} from "../shared/review.ts";
import { HttpError } from "./httpError.ts";
import { createLane } from "./oneShot.ts";
import type { RegistryEntry } from "./registry.ts";
import {
  buildReviewPrompt,
  createReviewer,
  DEFAULT_TIMEOUT_MS,
  INTERRUPTED_REASON,
  MAX_FINDINGS_CHARS,
  REVIEW_ACTOR,
  setReviewSpawner,
  type ReviewJob,
} from "./reviewer.ts";
import { deleteIssue, listComments, patchIssue } from "./store.ts";
import { scratch, seed, stored, type Scratch } from "./testStore.ts";

/** EventEmitter + PassThrough stand-in for the pi child, as planner.test.ts. */
class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kills: NodeJS.Signals[] = [];

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal ?? "SIGTERM");
    return true;
  }

  say(text: string): void {
    this.stdout.emit("data", Buffer.from(text, "utf8"));
  }

  complain(text: string): void {
    this.stderr.emit("data", Buffer.from(text, "utf8"));
  }

  exit(code: number | null): void {
    this.emit("exit", code, null);
  }
}

interface SpawnCall {
  cmd: string;
  args: string[];
  opts: SpawnOptions;
}

const PR = "https://github.com/acme/widgets/pull/7";

let tmp: Scratch;
let repo: string;
let entry: RegistryEntry;
let calls: SpawnCall[];
let children: FakeChild[];
let changed: string[];

function job(issueId: string, overrides: Partial<ReviewJob> = {}): ReviewJob {
  return {
    project: entry,
    issueId,
    prUrl: PR,
    step: { skills: ["review"], extra: "Be brief about {pr}." },
    ...overrides,
  };
}

function card(): string {
  return seed(repo, {
    title: "Review PR #7: add widgets",
    metadata: {
      pwui_source: "github",
      pwui_source_ref: "github-pr:acme/widgets#7",
      pwui_source_url: PR,
      pwui_review_queue: "1",
    },
  });
}

const stateOf = (id: string) => stored(repo, id).metadata[REVIEW_STATE_KEY];

/** The review comments on a card, parsed. */
function notes(
  id: string,
): { kind: string; payload: Record<string, unknown> }[] {
  return listComments(repo, id)
    .filter((comment) => comment.text.startsWith(`${REVIEW_PREFIX} `))
    .map((comment) => {
      const rest = comment.text.slice(REVIEW_PREFIX.length + 1);
      const space = rest.indexOf(" ");
      return {
        kind: rest.slice(0, space),
        payload: JSON.parse(rest.slice(space + 1)) as Record<string, unknown>,
      };
    });
}

/** Let the queue's awaits run until the next child has been spawned. */
async function spawned(count: number): Promise<void> {
  await vi.waitFor(() => expect(children).toHaveLength(count));
}

beforeEach(() => {
  tmp = scratch();
  repo = tmp.repo("widgets");
  entry = { id: "widgets-1", name: "widgets", path: repo };
  calls = [];
  children = [];
  changed = [];
  setReviewSpawner((cmd, args, opts) => {
    const child = new FakeChild();
    calls.push({ cmd, args, opts });
    children.push(child);
    return child;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  setReviewSpawner(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete process.env.PWUI_REVIEW_TIMEOUT_MS;
  tmp.cleanup();
});

function reviewer(deps: Partial<Parameters<typeof createReviewer>[0]> = {}) {
  return createReviewer({
    onChanged: (projectId) => changed.push(projectId),
    ...deps,
  });
}

describe("buildReviewPrompt", () => {
  const prompt = () => buildReviewPrompt(job("px-1"));

  it("names the pull request and carries the step as saved", () => {
    expect(prompt()).toContain(`Review this pull request for widgets: ${PR}`);
    expect(prompt()).toContain("Use the review skill.");
    expect(prompt()).toContain(`Review ${PR} for correctness`);
    expect(prompt()).toContain(`Be brief about ${PR}.`);
  });

  // The rules are the only thing between "review this" and a branch checked
  // out in the human's working copy or a comment posted in their name.
  it("forbids touching the checkout and GitHub", () => {
    const text = prompt();
    expect(text).toMatch(/Do not edit, create, or delete files/);
    expect(text).toMatch(/Do not check out, switch, or create branches/);
    expect(text).toMatch(
      /no comments, no reviews, no approvals, no labels, no merges/,
    );
    expect(text).toMatch(/Do not commit or push/);
    expect(text).toMatch(/Do not call any workgraph tool/);
  });

  it("says nothing about skills when the step names none", () => {
    const text = buildReviewPrompt(
      job("px-1", { step: { skills: [], extra: "" } }),
    );
    expect(text).toContain(`Review ${PR} for correctness`);
    expect(text).not.toMatch(/Use the .* skill|Use these skills/);
  });
});

describe("a review that succeeds", () => {
  // A review runs the tests of the pull request. With the board's
  // NODE_ENV=production, `npm ci` installs no devDependencies there.
  it("does not give the board's NODE_ENV to pi", async () => {
    const prior = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const id = card();
      reviewer().request(job(id));
      await spawned(1);
      const env = calls[0]!.opts.env as NodeJS.ProcessEnv;
      expect(env).not.toHaveProperty("NODE_ENV");
      expect(env.PATH).toBe(process.env.PATH);

      children[0]!.say("No findings.\n");
      children[0]!.exit(0);
      await vi.waitFor(() => expect(stateOf(id)).toBe("done"));
    } finally {
      if (prior === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prior;
    }
  });

  it("runs pi read-only in the repo and saves the findings on the card", async () => {
    const id = card();
    const queue = reviewer();
    queue.request(job(id));
    expect(stateOf(id)).toBe("queued");

    await spawned(1);
    const call = calls[0]!;
    expect(call.cmd).toBe("pi");
    expect(call.opts.cwd).toBe(repo);
    expect(call.args.slice(0, 4)).toEqual([
      "-p",
      "--no-session",
      "--exclude-tools",
      "edit,write",
    ]);
    expect(call.args.at(-1)).toBe(buildReviewPrompt(job(id)));
    expect(stateOf(id)).toBe("running");

    children[0]!.say("## PR Review\n\n");
    children[0]!.say("No findings. Recommended action: APPROVE\n");
    children[0]!.exit(0);
    await vi.waitFor(() => expect(stateOf(id)).toBe("done"));

    expect(notes(id)).toEqual([
      {
        kind: "result",
        payload: {
          prUrl: PR,
          skills: ["review"],
          findings: "## PR Review\n\nNo findings. Recommended action: APPROVE",
        },
      },
    ]);
    expect(listComments(repo, id)[0]!.author).toBe(REVIEW_ACTOR);
    expect(stored(repo, id).metadata[REVIEW_AT_KEY]).toEqual(
      expect.any(String),
    );
    // Every state change refreshed the board, and the queue is free again.
    expect(changed).toEqual(["widgets-1", "widgets-1", "widgets-1"]);
    await vi.waitFor(() => expect(queue.pending()).toBe(0));
  });

  it("does not move the card or change anything else about it", async () => {
    const id = card();
    const before = stored(repo, id);
    const queue = reviewer();
    queue.request(job(id));
    await spawned(1);
    children[0]!.say("Looks fine.");
    children[0]!.exit(0);
    await vi.waitFor(() => expect(stateOf(id)).toBe("done"));

    const after = stored(repo, id);
    expect(after.status).toBe(before.status);
    expect(after.title).toBe(before.title);
    expect(after.metadata.pwui_review_queue).toBe("1");
    expect(after.metadata.workgraph_phase).toBeUndefined();
  });

  it("keeps the end of an answer that runs long", async () => {
    const id = card();
    reviewer().request(job(id));
    await spawned(1);
    children[0]!.say("x".repeat(MAX_FINDINGS_CHARS));
    children[0]!.say("THE VERDICT");
    children[0]!.exit(0);
    await vi.waitFor(() => expect(stateOf(id)).toBe("done"));
    const findings = String(notes(id)[0]!.payload.findings);
    expect(findings).toHaveLength(MAX_FINDINGS_CHARS);
    expect(findings.endsWith("THE VERDICT")).toBe(true);
  });

  it("passes the model for the reviewer tier, and the dispatch guard when pi-workgraph is installed", async () => {
    fs.writeFileSync(
      path.join(tmp.piHome, "settings.json"),
      JSON.stringify({ packages: ["npm:pi-workgraph"] }),
    );
    const id = card();
    reviewer({
      modelArgs: async () => ["--model", "anthropic/claude-x"],
    }).request(job(id));
    await spawned(1);
    expect(calls[0]!.args).toEqual([
      "-p",
      "--no-session",
      "--exclude-tools",
      "edit,write",
      "--workgraph-dispatch=false",
      "--model",
      "anthropic/claude-x",
      buildReviewPrompt(job(id)),
    ]);
  });

  it("leaves the dispatch flag out when pi-workgraph is not installed", async () => {
    const id = card();
    reviewer().request(job(id));
    await spawned(1);
    expect(calls[0]!.args).not.toContain("--workgraph-dispatch=false");
  });
});

describe("a review that does not finish", () => {
  async function failing(
    act: (child: FakeChild) => void,
  ): Promise<{ id: string; reason: string }> {
    const id = card();
    reviewer().request(job(id));
    await spawned(1);
    act(children[0]!);
    await vi.waitFor(() => expect(stateOf(id)).toBe("failed"));
    const all = notes(id);
    expect(all).toHaveLength(1);
    expect(all[0]!.kind).toBe("failed");
    return { id, reason: String(all[0]!.payload.reason) };
  }

  it("records pi's own complaint when it exits non-zero", async () => {
    const { reason } = await failing((child) => {
      child.say("partial thoughts");
      child.complain("Error: no credentials for provider\n");
      child.exit(1);
    });
    expect(reason).toBe("Error: no credentials for provider");
  });

  it("names the exit code when pi said nothing", async () => {
    const { reason } = await failing((child) => child.exit(3));
    expect(reason).toBe("pi exited with code 3.");
  });

  it("does not call an empty answer a review", async () => {
    const { reason } = await failing((child) => {
      child.say("  \n");
      child.exit(0);
    });
    expect(reason).toMatch(/without writing any findings/);
  });

  it("stops a session that runs past the limit, and says so", async () => {
    process.env.PWUI_REVIEW_TIMEOUT_MS = "120000";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const id = card();
    reviewer().request(job(id));
    await vi.waitFor(() => expect(children).toHaveLength(1));
    vi.advanceTimersByTime(120_000);
    expect(children[0]!.kills).toEqual(["SIGKILL"]);
    children[0]!.exit(null);
    await vi.waitFor(() => expect(stateOf(id)).toBe("failed"));
    expect(String(notes(id)[0]!.payload.reason)).toBe(
      "The review ran past 2 minutes and was stopped.",
    );
  });

  it("defaults to a fifteen-minute limit", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(900_000);
  });

  it("fails the card, not the server, when the model cannot be resolved", async () => {
    const id = card();
    reviewer({
      modelArgs: async () => {
        throw new Error("Reviewer tier 'x/*' matches no installed model");
      },
    }).request(job(id));
    await vi.waitFor(() => expect(stateOf(id)).toBe("failed"));
    expect(calls).toHaveLength(0);
    expect(String(notes(id)[0]!.payload.reason)).toMatch(/Reviewer tier/);
  });

  it("stops offering reviews once pi turns out to be missing", async () => {
    setReviewSpawner(() => {
      throw Object.assign(new Error("spawn pi ENOENT"), { code: "ENOENT" });
    });
    const first = card();
    const queue = reviewer();
    queue.request(job(first));
    await vi.waitFor(() => expect(stateOf(first)).toBe("failed"));
    expect(String(notes(first)[0]!.payload.reason)).toMatch(
      /not on the server's PATH/,
    );

    const second = card();
    expect(() => queue.request(job(second))).toThrow(HttpError);
    expect(stateOf(second)).toBeUndefined();
  });

  it("survives the card being deleted mid-review", async () => {
    const id = card();
    const queue = reviewer();
    queue.request(job(id));
    await spawned(1);
    deleteIssue(repo, id);
    // Every write for this card now fails. None of them may throw.
    children[0]!.say("findings for a card that is gone");
    children[0]!.exit(0);
    await vi.waitFor(() => expect(queue.pending()).toBe(0));
  });
});

describe("the queue", () => {
  it("refuses a second review of a card that already has one going", async () => {
    const id = card();
    const queue = reviewer();
    queue.request(job(id));
    let refusal: unknown;
    try {
      queue.request(job(id));
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(HttpError);
    expect((refusal as HttpError).status).toBe(409);
    await spawned(1);
    expect(calls).toHaveLength(1);
  });

  it("allows another review once the first has settled", async () => {
    const id = card();
    const queue = reviewer();
    queue.request(job(id));
    await spawned(1);
    children[0]!.say("first");
    children[0]!.exit(0);
    await vi.waitFor(() => expect(queue.pending()).toBe(0));

    queue.request(job(id));
    await spawned(2);
    children[1]!.say("second");
    children[1]!.exit(0);
    await vi.waitFor(() => expect(notes(id)).toHaveLength(2));
    expect(stateOf(id)).toBe("done");
  });

  it("runs one review at a time, in the order asked", async () => {
    const first = card();
    const second = card();
    const queue = reviewer();
    queue.request(job(first));
    queue.request(job(second));
    await spawned(1);
    expect(stateOf(first)).toBe("running");
    expect(stateOf(second)).toBe("queued");

    children[0]!.say("one");
    children[0]!.exit(0);
    await spawned(2);
    expect(stateOf(second)).toBe("running");
  });

  it("waits for whatever else holds the shared lane", async () => {
    const lane = createLane();
    let release!: () => void;
    const other = lane(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const id = card();
    reviewer({ lane }).request(job(id));
    // Give the queue every chance to jump the lane.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(children).toHaveLength(0);
    expect(stateOf(id)).toBe("queued");

    release();
    await other;
    await spawned(1);
    expect(stateOf(id)).toBe("running");
  });

  it("kills what is running, drops what is queued, and takes no more", async () => {
    const first = card();
    const second = card();
    const queue = reviewer();
    queue.request(job(first));
    queue.request(job(second));
    await spawned(1);

    expect(queue.killAll()).toBe(1);
    expect(children[0]!.kills).toEqual(["SIGKILL"]);
    children[0]!.exit(null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // No second child, and the dying process wrote nothing on the way down:
    // the next start is what corrects the cards.
    expect(children).toHaveLength(1);
    expect(notes(first)).toEqual([]);
    expect(stateOf(first)).toBe("running");
    expect(() => queue.request(job(card()))).toThrow(HttpError);
  });
});

describe("reconcile", () => {
  it("un-sticks reviews a previous server left unfinished", () => {
    const set = (id: string, state: string) =>
      patchIssue(repo, id, { metadata: { [REVIEW_STATE_KEY]: state } });
    const running = card();
    const queued = card();
    const done = card();
    const failed = card();
    const untouched = card();
    set(running, "running");
    set(queued, "queued");
    set(done, "done");
    set(failed, "failed");

    const queue = reviewer();
    expect(queue.reconcile([entry])).toBe(2);
    for (const id of [running, queued]) {
      expect(stateOf(id)).toBe("failed");
      expect(notes(id)).toEqual([
        { kind: "failed", payload: { reason: INTERRUPTED_REASON } },
      ]);
    }
    // Settled reviews, and cards nobody asked to review, are left alone.
    expect(stateOf(done)).toBe("done");
    expect(stateOf(failed)).toBe("failed");
    expect(stateOf(untouched)).toBeUndefined();
    for (const id of [done, failed, untouched]) expect(notes(id)).toEqual([]);
    // Nothing left to correct the second time.
    expect(queue.reconcile([entry])).toBe(0);
  });

  // With automatic review on, an interrupted review is not a failure to
  // report: the card goes back to never reviewed, and is reviewed again.
  it("puts unfinished reviews back to never reviewed when asked to retry", () => {
    const set = (id: string, state: string) =>
      patchIssue(repo, id, {
        metadata: { [REVIEW_STATE_KEY]: state, pwui_review_at: "2026-08-01" },
      });
    const running = card();
    const queued = card();
    const done = card();
    set(running, "running");
    set(queued, "queued");
    set(done, "done");

    expect(reviewer().reconcile([entry], { retry: true })).toBe(2);
    for (const id of [running, queued]) {
      expect(stateOf(id)).toBeUndefined();
      expect(stored(repo, id).metadata.pwui_review_at).toBeUndefined();
      expect(notes(id)).toEqual([]);
    }
    expect(stateOf(done)).toBe("done");
  });

  it("leaves a review this server is running alone", async () => {
    const id = card();
    const queue = reviewer();
    queue.request(job(id));
    await spawned(1);
    expect(queue.reconcile([entry])).toBe(0);
    expect(stateOf(id)).toBe("running");
  });

  it("skips a watched folder with no work store", () => {
    const empty = tmp.repo("empty");
    expect(
      reviewer().reconcile([{ id: "empty-1", name: "empty", path: empty }]),
    ).toBe(0);
  });
});
