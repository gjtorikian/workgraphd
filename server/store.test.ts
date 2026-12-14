import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addComment,
  centralKey,
  changeToken,
  closeAllStores,
  createIssue,
  deleteIssue,
  findDatabase,
  hasWorkspace,
  initWorkspace,
  listComments,
  listIssues,
  patchIssue,
  resolveRepoRoot,
  showIssue,
  StoreError,
} from "./store.ts";

let scratch: string;
let piHome: string;
const saved = {
  home: process.env.PWUI_PI_HOME,
  store: process.env.WORKGRAPH_STORE,
};

beforeEach(() => {
  // realpath: macOS hands out /var/… tmp paths that resolve to /private/var/….
  scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pwui-store-")),
  );
  piHome = path.join(scratch, "pi-home");
  fs.mkdirSync(piHome);
  process.env.PWUI_PI_HOME = piHome;
  delete process.env.WORKGRAPH_STORE;
});

afterEach(() => {
  closeAllStores();
  if (saved.home === undefined) delete process.env.PWUI_PI_HOME;
  else process.env.PWUI_PI_HOME = saved.home;
  if (saved.store === undefined) delete process.env.WORKGRAPH_STORE;
  else process.env.WORKGRAPH_STORE = saved.store;
  fs.rmSync(scratch, { recursive: true, force: true });
});

function repo(name = "sdk-node"): string {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function setStorePolicy(store: string): void {
  fs.writeFileSync(
    path.join(piHome, "settings.json"),
    JSON.stringify({ workgraph: { store } }),
  );
}

/** A second connection, standing in for a coordinator in another process. */
function elsewhere(file: string, sql: string): void {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(sql);
  db.close();
}

describe("a repo with no store", () => {
  // Not an error: it is a repo nobody has given work to yet.
  it("reads as empty rather than failing", () => {
    const dir = repo();
    expect(hasWorkspace(dir)).toBe(false);
    expect(listIssues(dir)).toBeNull();
    expect(showIssue(dir, "x-1")).toBeNull();
    expect(listComments(dir, "x-1")).toEqual([]);
    expect(changeToken(dir)).toBeNull();
  });

  it("refuses a write to an issue that cannot exist", () => {
    expect(() =>
      patchIssue(repo(), "x-1", { fields: { status: "open" } }),
    ).toThrow(StoreError);
  });

  it("does not create a store just by being read", () => {
    const dir = repo();
    listIssues(dir);
    changeToken(dir);
    expect(fs.existsSync(path.join(dir, ".workgraph"))).toBe(false);
  });
});

describe("initWorkspace", () => {
  it("creates the in-repo store with a .gitignore so nothing is checked in", () => {
    const dir = repo("workos-rust");
    const workspace = initWorkspace(dir);
    expect(workspace).toMatchObject({
      root: dir,
      databasePath: path.join(dir, ".workgraph", "workgraph.db"),
      prefix: "workosru",
      created: true,
    });
    expect(
      fs.readFileSync(path.join(dir, ".workgraph", ".gitignore"), "utf8"),
    ).toBe("workgraph.db\nworkgraph.db-*\nproof/\n");
    expect(listIssues(dir)).toEqual([]);
  });

  it("leaves an existing workspace alone", () => {
    const dir = repo();
    initWorkspace(dir);
    createIssue(dir, { title: "kept" });
    expect(initWorkspace(dir).created).toBe(false);
    expect(listIssues(dir)).toHaveLength(1);
  });

  // The same schema pi-workgraph creates, so a coordinator opening this file
  // finds every table it expects.
  it("stamps the schema version pi-workgraph reads", () => {
    const { databasePath } = initWorkspace(repo());
    const db = new DatabaseSync(databasePath, { readOnly: true });
    const meta = Object.fromEntries(
      (
        db.prepare("SELECT key, value FROM meta").all() as {
          key: string;
          value: string;
        }[]
      ).map((row) => [row.key, row.value]),
    );
    db.close();
    expect(meta).toEqual({ schema_version: "1", prefix: "sdknode" });
  });
});

describe("where the store lives", () => {
  it("finds an ancestor's store, like git finds .git", () => {
    const dir = repo();
    initWorkspace(dir);
    const nested = path.join(dir, "packages", "core");
    fs.mkdirSync(nested, { recursive: true });
    expect(findDatabase(nested)).toBe(
      path.join(dir, ".workgraph", "workgraph.db"),
    );
  });

  it("creates new stores centrally under the central policy", () => {
    setStorePolicy("central");
    const dir = repo();
    const workspace = initWorkspace(dir);
    expect(workspace.databasePath).toBe(
      path.join(piHome, "workgraph", centralKey(dir), "workgraph.db"),
    );
    // Nothing inside the repository at all.
    expect(fs.existsSync(path.join(dir, ".workgraph"))).toBe(false);
    expect(
      fs.readFileSync(
        path.join(path.dirname(workspace.databasePath), "repo"),
        "utf8",
      ),
    ).toBe(`${dir}\n`);
    createIssue(dir, { title: "central" });
    expect(listIssues(dir)).toHaveLength(1);
  });

  it("honors a custom central directory", () => {
    const custom = path.join(scratch, "graphs");
    setStorePolicy(custom);
    const dir = repo();
    expect(initWorkspace(dir).databasePath).toBe(
      path.join(custom, centralKey(dir), "workgraph.db"),
    );
  });

  // Switching the policy must never strand a graph.
  it("prefers an existing in-repo store over the central policy", () => {
    const dir = repo();
    initWorkspace(dir);
    createIssue(dir, { title: "in repo" });
    setStorePolicy("central");
    expect(findDatabase(dir)).toBe(
      path.join(dir, ".workgraph", "workgraph.db"),
    );
    expect(listIssues(dir)).toHaveLength(1);
  });

  it("lets the repo's own settings override the machine's", () => {
    setStorePolicy("central");
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".pi"));
    fs.writeFileSync(
      path.join(dir, ".pi", "settings.json"),
      JSON.stringify({ workgraph: { store: "repo" } }),
    );
    expect(initWorkspace(dir).databasePath).toBe(
      path.join(dir, ".workgraph", "workgraph.db"),
    );
  });

  // pi-workgraph reads its block from workgraph.json too: the file is the
  // block itself, with no `workgraph` key around it.
  it("reads the policy from a workgraph.json", () => {
    fs.writeFileSync(
      path.join(piHome, "workgraph.json"),
      JSON.stringify({ store: "central" }),
    );
    const dir = repo();
    expect(initWorkspace(dir).databasePath).toBe(
      path.join(piHome, "workgraph", centralKey(dir), "workgraph.db"),
    );
  });

  it("lets workgraph.json win over the settings.json beside it", () => {
    setStorePolicy("central");
    fs.writeFileSync(
      path.join(piHome, "workgraph.json"),
      JSON.stringify({ store: "repo" }),
    );
    const dir = repo();
    expect(initWorkspace(dir).databasePath).toBe(
      path.join(dir, ".workgraph", "workgraph.db"),
    );
  });

  it("lets a repo's workgraph.json override the machine's settings", () => {
    setStorePolicy("central");
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".pi"));
    fs.writeFileSync(
      path.join(dir, ".pi", "workgraph.json"),
      JSON.stringify({ store: "repo" }),
    );
    expect(initWorkspace(dir).databasePath).toBe(
      path.join(dir, ".workgraph", "workgraph.db"),
    );
  });

  // The settings.json shape pasted into workgraph.json is not read.
  it("ignores a workgraph key inside workgraph.json", () => {
    fs.writeFileSync(
      path.join(piHome, "workgraph.json"),
      JSON.stringify({ workgraph: { store: "central" } }),
    );
    const dir = repo();
    expect(initWorkspace(dir).databasePath).toBe(
      path.join(dir, ".workgraph", "workgraph.db"),
    );
  });

  // What a coordinator launched by this server would inherit.
  it("lets WORKGRAPH_STORE override both settings files", () => {
    process.env.WORKGRAPH_STORE = "central";
    const dir = repo();
    expect(initWorkspace(dir).databasePath).toContain(
      path.join(piHome, "workgraph"),
    );
  });

  // A worktree's workers must see the graph of the checkout that spawned them.
  it("keys a git worktree to its main checkout", () => {
    const main = repo("main-checkout");
    fs.mkdirSync(path.join(main, ".git", "worktrees", "wt"), {
      recursive: true,
    });
    const worktree = repo("wt");
    fs.writeFileSync(
      path.join(worktree, ".git"),
      `gitdir: ${path.join(main, ".git", "worktrees", "wt")}\n`,
    );
    expect(resolveRepoRoot(worktree)).toBe(main);
    expect(resolveRepoRoot(path.join(main))).toBe(main);
  });
});

describe("createIssue", () => {
  it("initializes the workspace on the first issue", () => {
    const dir = repo();
    const issue = createIssue(
      dir,
      { title: "First", description: "why" },
      "ui@host",
    );
    expect(issue.id).toMatch(/^sdknode-[0-9a-z]{3}$/);
    expect(issue).toMatchObject({
      title: "First",
      description: "why",
      status: "open",
      priority: 2,
      issue_type: "task",
      metadata: {},
      dependency_count: 0,
      dependent_count: 0,
    });
    expect(issue.created_at).toBe(issue.updated_at);
    expect(hasWorkspace(dir)).toBe(true);
  });

  // An unapproved issue is a draft: no lifecycle keys unless the caller says so.
  it("stamps only the metadata it is given, in the same insert", () => {
    const dir = repo();
    const issue = createIssue(dir, {
      title: "Imported",
      metadata: { pwui_source: "github", pwui_review_queue: true },
    });
    expect(issue.metadata).toEqual({
      pwui_source: "github",
      pwui_review_queue: true,
    });
  });

  it("omits unset optional columns instead of returning nulls", () => {
    const issue = createIssue(repo(), { title: "Bare" });
    expect(Object.keys(issue).sort()).toEqual(
      [
        "created_at",
        "dependency_count",
        "dependent_count",
        "id",
        "issue_type",
        "metadata",
        "priority",
        "status",
        "title",
        "updated_at",
      ].sort(),
    );
  });

  it("lists issues oldest first", () => {
    const dir = repo();
    const a = createIssue(dir, { title: "a" });
    const b = createIssue(dir, { title: "b" });
    expect(listIssues(dir)?.map((issue) => issue.id)).toEqual([a.id, b.id]);
  });
});

describe("patchIssue", () => {
  it("merges metadata per key and leaves other keys alone", () => {
    const dir = repo();
    const { id } = createIssue(dir, {
      title: "t",
      metadata: { lease_epoch: 3, workgraph_phase: "draft" },
    });
    const after = patchIssue(dir, id, {
      metadata: { workgraph_phase: "ready" },
    });
    expect(after.metadata).toEqual({
      lease_epoch: 3,
      workgraph_phase: "ready",
    });
  });

  // Values round-trip as written — a boolean stays a boolean — because
  // pi-workgraph's readers compare against real booleans.
  it("keeps metadata value types", () => {
    const dir = repo();
    const { id } = createIssue(dir, { title: "t" });
    const after = patchIssue(dir, id, {
      metadata: { workgraph_halted: false, lease_epoch: 4, note: "4" },
    });
    expect(after.metadata).toEqual({
      workgraph_halted: false,
      lease_epoch: 4,
      note: "4",
    });
  });

  // The whole point: an approval or a halt is one row write, so a coordinator
  // can never observe half of it.
  it("lands metadata, removals, and columns in one write", () => {
    const dir = repo();
    const { id } = createIssue(dir, {
      title: "t",
      metadata: {
        lease_holder: "run/1",
        lease_expires_at: "x",
        lease_epoch: 1,
      },
    });
    const { databasePath } = initWorkspace(dir);
    elsewhere(
      databasePath,
      `UPDATE issues SET assignee = 'run/1', status = 'in_progress'`,
    );

    const before = showIssue(dir, id)!;
    const after = patchIssue(
      dir,
      id,
      {
        metadata: { workgraph_phase: "draft", lease_epoch: 2 },
        unset: ["lease_holder", "lease_expires_at"],
        fields: { status: "open", assignee: null, priority: 0 },
      },
      "ui@host",
    );
    expect(before.assignee).toBe("run/1");
    expect(after.assignee).toBeUndefined();
    expect(after.status).toBe("open");
    expect(after.priority).toBe(0);
    expect(after.metadata).toEqual({
      workgraph_phase: "draft",
      lease_epoch: 2,
    });
  });

  it("writes title, description, and acceptance criteria", () => {
    const dir = repo();
    const { id } = createIssue(dir, { title: "old" });
    const after = patchIssue(dir, id, {
      fields: { title: "new", description: "d", acceptance: "a" },
    });
    expect(after).toMatchObject({
      title: "new",
      description: "d",
      acceptance_criteria: "a",
    });
  });

  // closed_at is what the board's Done window reads.
  it("stamps closed_at on close, keeps it on a repeat, clears it on reopen", () => {
    const dir = repo();
    const { id } = createIssue(dir, { title: "t" });
    const closed = patchIssue(dir, id, { fields: { status: "closed" } });
    expect(closed.closed_at).toBeTruthy();
    const again = patchIssue(dir, id, { fields: { status: "closed" } });
    expect(again.closed_at).toBe(closed.closed_at);
    expect(
      patchIssue(dir, id, { fields: { status: "open" } }).closed_at,
    ).toBeUndefined();
  });

  // pi-workgraph writes it; an outcome is not recorded for an override.
  it("reads why an issue closed, when the closer said", () => {
    const dir = repo();
    const { id } = createIssue(dir, { title: "t" });
    expect(showIssue(dir, id)?.close_reason).toBeUndefined();
    const db = new DatabaseSync(initWorkspace(dir).databasePath);
    try {
      db.prepare("UPDATE issues SET close_reason = ? WHERE id = ?").run(
        "override: shipped by hand",
        id,
      );
    } finally {
      db.close();
    }
    expect(showIssue(dir, id)?.close_reason).toBe("override: shipped by hand");
    expect(listIssues(dir)?.[0]?.close_reason).toBe(
      "override: shipped by hand",
    );
  });

  it("bumps updated_at on every write", async () => {
    const dir = repo();
    const created = createIssue(dir, { title: "t" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const after = patchIssue(dir, created.id, { metadata: { k: "v" } });
    expect(Date.parse(after.updated_at)).toBeGreaterThan(
      Date.parse(created.updated_at),
    );
  });

  it("is a no-op for an empty patch", () => {
    const dir = repo();
    const created = createIssue(dir, { title: "t" });
    expect(patchIssue(dir, created.id, {})).toEqual(created);
  });

  // A metadata key is data, never SQL.
  it("treats an odd metadata key as a key", () => {
    const dir = repo();
    const { id } = createIssue(dir, { title: "t", metadata: { keep: 1 } });
    const after = patchIssue(dir, id, {
      unset: ["x') ; DROP TABLE issues; --"],
    });
    expect(after.metadata).toEqual({ keep: 1 });
    expect(listIssues(dir)).toHaveLength(1);
  });

  it("reports a missing issue as missing", () => {
    const dir = repo();
    createIssue(dir, { title: "t" });
    expect.assertions(1);
    try {
      patchIssue(dir, "nope-1", { fields: { status: "open" } });
    } catch (e) {
      expect((e as StoreError).kind).toBe("missing");
    }
  });
});

describe("comments", () => {
  it("appends in order and reads back with author and time", () => {
    const dir = repo();
    const { id } = createIssue(dir, { title: "t" });
    addComment(dir, id, "first", "ui@host");
    addComment(dir, id, "second");
    const comments = listComments(dir, id);
    expect(comments.map((c) => [c.text, c.author])).toEqual([
      ["first", "ui@host"],
      ["second", undefined],
    ]);
    expect(comments[0]!.issue_id).toBe(id);
    expect(Date.parse(comments[0]!.created_at)).not.toBeNaN();
  });

  it("refuses a comment on an issue that does not exist", () => {
    const dir = repo();
    createIssue(dir, { title: "t" });
    expect(() => addComment(dir, "nope-1", "x")).toThrow(/not found/);
  });
});

describe("deleteIssue", () => {
  it("removes the issue, its comments, and its dependency edges only", () => {
    const dir = repo();
    const blocker = createIssue(dir, { title: "blocker" });
    const blocked = createIssue(dir, { title: "blocked" });
    addComment(dir, blocker.id, "audit");
    const { databasePath } = initWorkspace(dir);
    elsewhere(
      databasePath,
      `INSERT INTO dependencies (issue_id, depends_on, created_at) VALUES ('${blocked.id}', '${blocker.id}', 'now')`,
    );
    expect(showIssue(dir, blocked.id)?.dependency_count).toBe(1);
    expect(showIssue(dir, blocker.id)?.dependent_count).toBe(1);

    deleteIssue(dir, blocker.id);

    expect(showIssue(dir, blocker.id)).toBeNull();
    expect(listComments(dir, blocker.id)).toEqual([]);
    // The dependent survives, no longer blocked by something that is gone.
    expect(showIssue(dir, blocked.id)?.dependency_count).toBe(0);
  });

  it("reports a missing issue as missing and deletes nothing", () => {
    const dir = repo();
    createIssue(dir, { title: "t" });
    expect(() => deleteIssue(dir, "nope-1")).toThrow(/not found/);
    expect(listIssues(dir)).toHaveLength(1);
  });
});

describe("changeToken", () => {
  // This is the board's whole change detection: a coordinator is another
  // process, and its commit has to be noticed without re-reading on a guess.
  it("moves when another connection commits, and only then", () => {
    const dir = repo();
    const { id } = createIssue(dir, { title: "t" });
    const { databasePath } = initWorkspace(dir);
    const before = changeToken(dir);
    expect(changeToken(dir)).toBe(before);

    elsewhere(
      databasePath,
      `UPDATE issues SET title = 'changed' WHERE id = '${id}'`,
    );

    expect(changeToken(dir)).not.toBe(before);
    expect(showIssue(dir, id)?.title).toBe("changed");
  });

  it("moves when the store appears", () => {
    const dir = repo();
    expect(changeToken(dir)).toBeNull();
    initWorkspace(dir);
    expect(changeToken(dir)).not.toBeNull();
  });

  // An open handle keeps reading a deleted database forever unless the
  // replacement is noticed.
  it("follows a store that was deleted and recreated", () => {
    const dir = repo();
    createIssue(dir, { title: "old graph" });
    const before = changeToken(dir);
    // The handle stays open, as it would in a running server.
    fs.rmSync(path.join(dir, ".workgraph"), { recursive: true });
    expect(changeToken(dir)).toBeNull();
    expect(listIssues(dir)).toBeNull();

    createIssue(dir, { title: "new graph" });
    expect(changeToken(dir)).not.toBe(before);
    expect(listIssues(dir)?.map((issue) => issue.title)).toEqual(["new graph"]);
  });
});

describe("schema guard", () => {
  // A newer pi-workgraph may mean something else by these tables. Refusing
  // beats writing the old shape into them.
  it("refuses a store with a newer schema version, without touching it", () => {
    const dir = repo();
    const { databasePath } = initWorkspace(dir);
    closeAllStores();
    elsewhere(
      databasePath,
      "UPDATE meta SET value = '2' WHERE key = 'schema_version'",
    );
    expect.assertions(2);
    try {
      listIssues(dir);
    } catch (e) {
      expect((e as StoreError).kind).toBe("schema");
      expect((e as Error).message).toContain("version 2");
    }
  });

  it("opens a store pi-workgraph created before any issue existed", () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".workgraph"));
    // Exactly what a fresh pi-workgraph database holds: tables, a version,
    // and no prefix row yet.
    elsewhere(
      path.join(dir, ".workgraph", "workgraph.db"),
      "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '1')",
    );
    expect(listIssues(dir)).toEqual([]);
    expect(createIssue(dir, { title: "t" }).id).toMatch(/^wg-/);
  });
});
