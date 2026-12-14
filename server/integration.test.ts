/**
 * Interop with the REAL pi-workgraph store.
 *
 * This server reads and writes pi-workgraph's database with its own adapter
 * (server/store.ts) rather than importing pi-workgraph's code, so the schema
 * is the contract — and a contract only holds while someone checks it. These
 * tests load pi-workgraph's actual store and lifecycle modules and make the
 * two clients work the same file: what one writes, the other must read the
 * way it was meant.
 *
 * They run only when a pi-workgraph checkout is available — a sibling
 * `../pi-workgraph`, or wherever `PWUI_PI_WORKGRAPH_DIR` points.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { haltIssue } from "./issueControl.ts";
import { normalizeIssue } from "./normalize.ts";
import {
  addComment,
  changeToken,
  createIssue,
  initWorkspace,
  listComments,
  listIssues,
  showIssue,
} from "./store.ts";
import { scratch, type Scratch } from "./testStore.ts";
import { buildTimeline } from "./timeline.ts";
import { approve } from "./workgraph.ts";

const ENGINE_DIR =
  process.env.PWUI_PI_WORKGRAPH_DIR ??
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../pi-workgraph",
  );
const ENGINE =
  fs.existsSync(path.join(ENGINE_DIR, "src", "store.ts")) &&
  fs.existsSync(path.join(ENGINE_DIR, "node_modules"));

/** The slice of pi-workgraph's store this file drives. */
interface EngineStore {
  initWorkspaceSync(dir: string): { databasePath: string; prefix: string };
  closeAllWorkspaces(): void;
  createIssue(
    cwd: string,
    input: Record<string, unknown>,
    actor?: string,
  ): Promise<{ id: string }>;
  show(cwd: string, id: string): Promise<EngineIssue>;
  ready(cwd: string, limit?: number): Promise<EngineIssue[]>;
  claimNext(cwd: string, actor: string): Promise<EngineIssue | null>;
  setMetadata(
    cwd: string,
    id: string,
    kv: Record<string, unknown>,
    actor?: string,
  ): Promise<void>;
  addComment(
    cwd: string,
    id: string,
    text: string,
    actor?: string,
  ): Promise<void>;
  listComments(
    cwd: string,
    id: string,
  ): Promise<{ text: string; author?: string }[]>;
}
interface EngineIssue {
  id: string;
  status: string;
  assignee?: string;
  acceptance_criteria?: string;
  metadata: Record<string, unknown>;
}
interface EngineLifecycle {
  phaseOf(issue: EngineIssue): string | undefined;
  isLifecycleV1(issue: EngineIssue): boolean;
  workflowClassOf(issue: EngineIssue): string;
  riskTierOf(issue: EngineIssue): string | undefined;
  planApprovedOf(issue: EngineIssue): boolean;
}

/** Every table and index definition in a database, whitespace-insensitive. */
function schemaOf(file: string): string[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (
      db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { sql: string }[]
    ).map((row) =>
      row.sql
        .replace(/\s+/g, " ")
        .replace(/IF NOT EXISTS /g, "")
        .trim(),
    );
  } finally {
    db.close();
  }
}

describe.runIf(ENGINE)("interop with pi-workgraph's own store", () => {
  let engine: EngineStore;
  let lifecycle: EngineLifecycle;
  let tmp: Scratch;

  beforeAll(async () => {
    // `/@fs/` is how Vite addresses a file outside the project root.
    const load = (name: string) =>
      import(/* @vite-ignore */ `/@fs${path.join(ENGINE_DIR, "src", name)}`);
    engine = (await load("store.ts")) as EngineStore;
    lifecycle = (await load("lifecycle.ts")) as EngineLifecycle;
  });

  beforeEach(() => {
    tmp = scratch();
  });

  afterEach(() => {
    engine.closeAllWorkspaces();
    tmp.cleanup();
  });

  afterAll(() => {
    engine?.closeAllWorkspaces();
  });

  // The whole premise of a second client: one schema, however it was created.
  it("creates the same schema pi-workgraph does", () => {
    const ours = initWorkspace(tmp.repo("ours")).databasePath;
    const theirs = engine.initWorkspaceSync(tmp.repo("theirs")).databasePath;
    expect(schemaOf(ours)).toEqual(schemaOf(theirs));
  });

  it("initializes a workspace exactly as workgraph_init would", () => {
    const ours = initWorkspace(tmp.repo("workos-rust"));
    const other = tmp.repo("elsewhere/workos-rust");
    const theirs = engine.initWorkspaceSync(other);
    expect(ours.prefix).toBe(theirs.prefix);
    expect(
      fs.readFileSync(
        path.join(path.dirname(ours.databasePath), ".gitignore"),
        "utf8",
      ),
    ).toBe(
      fs.readFileSync(
        path.join(path.dirname(theirs.databasePath), ".gitignore"),
        "utf8",
      ),
    );
  });

  it("reads what pi-workgraph writes: an approved issue and a live lease", async () => {
    const repo = tmp.repo();
    engine.initWorkspaceSync(repo);
    const created = await engine.createIssue(
      repo,
      {
        title: "Add retry backoff",
        description: "why",
        acceptanceCriteria: "tests pass",
        riskTier: "high",
        approved: true,
      },
      "garen@host",
    );
    const claimed = await engine.claimNext(repo, "workgraph-run/abc");
    expect(claimed?.id).toBe(created.id);
    await engine.setMetadata(repo, created.id, {
      lease_holder: "workgraph-run/abc",
      lease_epoch: 1,
      lease_expires_at: new Date(Date.now() + 300_000).toISOString(),
      workgraph_phase: "planning",
    });

    const issue = normalizeIssue(showIssue(repo, created.id)!);
    expect(issue).toMatchObject({
      title: "Add retry backoff",
      acceptance: "tests pass",
      status: "in_progress",
      assignee: "workgraph-run/abc",
      phase: "planning",
      legacy: false,
      riskTier: "high",
    });
    expect(issue.lease).toMatchObject({
      holder: "workgraph-run/abc",
      epoch: 1,
      live: true,
    });
    expect(listIssues(repo)).toHaveLength(1);
  });

  // The board's change detection, against the real writer.
  it("notices pi-workgraph's writes through the change token", async () => {
    const repo = tmp.repo();
    const draft = createIssue(repo, { title: "Draft" });
    const before = changeToken(repo);

    await engine.setMetadata(repo, draft.id, { workgraph_phase: "draft" });

    expect(changeToken(repo)).not.toBe(before);
  });

  it("writes an approval pi-workgraph accepts and dispatches", async () => {
    const repo = tmp.repo();
    const draft = createIssue(repo, { title: "From the board" }, "ui@host");

    // An unapproved draft carries no lifecycle metadata, so it is "ready" to
    // the store's own query — but not lifecycle work the coordinator claims.
    expect(lifecycle.isLifecycleV1(await engine.show(repo, draft.id))).toBe(
      false,
    );

    await approve(repo, draft.id, {
      riskTier: "high",
      acceptanceCriteria: "exponential backoff is covered by tests",
      priority: 0,
    });

    const seen = await engine.show(repo, draft.id);
    expect(lifecycle.isLifecycleV1(seen)).toBe(true);
    expect(lifecycle.phaseOf(seen)).toBe("ready");
    expect(lifecycle.workflowClassOf(seen)).toBe("planned");
    expect(lifecycle.riskTierOf(seen)).toBe("high");
    expect(lifecycle.planApprovedOf(seen)).toBe(false);
    expect(seen.acceptance_criteria).toBe(
      "exponential backoff is covered by tests",
    );
    expect((await engine.ready(repo)).map((issue) => issue.id)).toEqual([
      draft.id,
    ]);

    // And the coordinator can take it from there.
    expect((await engine.claimNext(repo, "workgraph-run/xyz"))?.id).toBe(
      draft.id,
    );
    expect(normalizeIssue(showIssue(repo, draft.id)!).assignee).toBe(
      "workgraph-run/xyz",
    );
  });

  it("halts a claimed issue so pi-workgraph sees it fenced and unowned", async () => {
    const repo = tmp.repo();
    engine.initWorkspaceSync(repo);
    const created = await engine.createIssue(repo, {
      title: "Held",
      approved: true,
    });
    await engine.claimNext(repo, "workgraph-run/abc");
    await engine.setMetadata(repo, created.id, {
      lease_holder: "workgraph-run/abc",
      lease_epoch: 2,
      lease_expires_at: new Date(Date.now() + 300_000).toISOString(),
      workgraph_phase: "implementing",
      workgraph_workflow_run_id: "workgraph-run/abc",
    });

    await haltIssue(repo, created.id, async () => ({ warning: null }));

    const seen = await engine.show(repo, created.id);
    expect(seen.assignee).toBeUndefined();
    expect(seen.status).toBe("open");
    expect(seen.metadata.lease_holder).toBeUndefined();
    expect(seen.metadata.lease_expires_at).toBeUndefined();
    // The fencing token only ever goes up: a result under epoch 2 is stale.
    expect(seen.metadata.lease_epoch).toBe(3);
    expect(lifecycle.phaseOf(seen)).toBe("draft");
    expect(seen.metadata.workgraph_halted).toBe(true);
  });

  it("shares one comment trail in both directions", async () => {
    const repo = tmp.repo();
    const draft = createIssue(repo, { title: "Trail" });

    await engine.addComment(
      repo,
      draft.id,
      `workgraph-lease claim ${JSON.stringify({ holder: "workgraph-run/abc" })}`,
      "coordinator@host",
    );
    addComment(repo, draft.id, "a human note", "ui@host");

    const timeline = buildTimeline(listComments(repo, draft.id));
    expect(timeline.map((event) => [event.kind, event.label])).toEqual([
      ["lease", "claim"],
      ["comment", "comment"],
    ]);
    expect(
      (await engine.listComments(repo, draft.id)).map((c) => c.text),
    ).toEqual([
      expect.stringContaining("workgraph-lease claim"),
      "a human note",
    ]);
  });
});
