/**
 * pi-workgraph's work store, read and written in place: one SQLite database
 * per repository, opened through Node's built-in `node:sqlite`. Every issue
 * read and write in this server goes through here.
 *
 * The database belongs to pi-workgraph (its src/store.ts). This module is a
 * second client of the same file, so it follows that module rule for rule:
 *
 *  - WHERE the database lives. `<repo>/.workgraph/workgraph.db`, found by
 *    walking up from the repo like git finds `.git`; or, under the `central`
 *    store policy (`workgraph.store` in Pi's settings), a file under
 *    `~/.pi/agent/workgraph/<repo-key>/`. An existing in-repo store always
 *    wins. A coordinator started in a repo and this server looking at the
 *    same repo must land on the same file, or the board shows a graph
 *    nobody is working.
 *  - HOW it is opened. WAL journaling and a busy timeout, which is the whole
 *    cross-process contract: a coordinator writes while this server reads.
 *  - HOW a write looks. Every write stamps `updated_at`; metadata is a JSON
 *    column merged per key with `json_patch`, so two writers on different
 *    keys never clobber each other.
 *
 * The schema is the contract. A database stamped with a newer schema version
 * than this module knows is refused rather than guessed at.
 *
 * A repository with no database yet is NOT an error — it is a repo nobody has
 * given work to. Reads answer null/empty for it; the first issue created
 * here initializes the workspace exactly as `workgraph_init` would.
 *
 * Everything is synchronous (`DatabaseSync`) and takes microseconds to
 * milliseconds, which is what lets the board read every watched repo on a
 * timer instead of rationing reads the way it had to with a CLI per query.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { piAgentDir, projectPiDir, workgraphFilesIn } from "./piSettings.ts";

/** Directory (under the workspace root) that holds the database. */
export const STORE_DIR = ".workgraph";
export const STORE_FILE = "workgraph.db";
/** Where pi-workgraph keeps its check logs, beside the database. This UI
 * never writes there; it only has to keep the folder out of git, the same
 * way `workgraph_init` does, or a check's own log would show up as an
 * untracked file in the tree that check just judged. */
const PROOF_DIR = "proof";
/** The on-disk schema version this module reads and writes. */
export const SCHEMA_VERSION = 1;

export class StoreError extends Error {
  constructor(
    message: string,
    /** `missing`: no such issue or workspace. `schema`: a store this module
     * must not touch. */
    readonly kind: "missing" | "schema" | "failed" = "failed",
  ) {
    super(message);
    this.name = "StoreError";
  }
}

/** Metadata values round-trip as written; readers normalize. */
export type MetadataValue = string | number | boolean;

/** One issue row, as stored. Keys are omitted when unset, like the store's
 * own `WorkIssue`. */
export interface StoreIssue {
  id: string;
  title: string;
  description?: string;
  acceptance_criteria?: string;
  status: string;
  priority: number;
  issue_type: string;
  assignee?: string;
  created_at: string;
  updated_at: string;
  closed_at?: string;
  /** Why the issue closed, when the closer said. pi-workgraph's override
   * tool starts it with `override: `. */
  close_reason?: string;
  metadata: Record<string, unknown>;
  /** Issues this one is blocked by. */
  dependency_count: number;
  /** Issues blocked by this one. */
  dependent_count: number;
}

/** A comment on an issue — the audit, verdict, and plan trails ride here. */
export interface StoreComment {
  id: string;
  issue_id: string;
  author?: string;
  text: string;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Location — mirrors pi-workgraph's store policy and discovery.
// ---------------------------------------------------------------------------

/** `store` in one file: under the `workgraph` key of a settings.json, at the
 * top level of a workgraph.json (that file is the block itself). */
function storeIn(file: string, underKey: boolean): string | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    const block = underKey
      ? (parsed as { workgraph?: unknown } | null)?.workgraph
      : parsed;
    const value = (block as { store?: unknown } | null)?.store;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch {
    // Missing or unparseable settings mean "no policy set", as they do to pi.
    return undefined;
  }
}

/** One settings directory's policy. pi-workgraph reads its block from two
 * files there, and workgraph.json wins where both set a key. */
function settingIn(dir: string): string | undefined {
  const files = workgraphFilesIn(dir);
  return storeIn(files.own, false) ?? storeIn(files.settings, true);
}

/** The store policy for a repo, most explicit first: the env a launched
 * coordinator would inherit, the repo's own settings, the machine's. */
function storeSetting(root: string): string | undefined {
  return (
    process.env.WORKGRAPH_STORE?.trim() ||
    settingIn(projectPiDir(root)) ||
    settingIn(piAgentDir())
  );
}

function policyFor(root: string): { central: boolean; centralDir: string } {
  const setting = storeSetting(root);
  const agentCentral = path.join(piAgentDir(), "workgraph");
  if (!setting || setting === "repo") {
    return { central: false, centralDir: agentCentral };
  }
  if (setting === "central") return { central: true, centralDir: agentCentral };
  return {
    central: true,
    centralDir: path.resolve(setting.replace(/^~(?=$|\/)/, os.homedir())),
  };
}

/**
 * The repository identity for `dir`: the nearest ancestor holding `.git`,
 * resolved through a worktree's `.git` file to the MAIN checkout. A directory
 * outside any git repository is its own root.
 */
export function resolveRepoRoot(dir: string): string {
  let current = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(current, ".git");
    if (fs.existsSync(dotGit)) {
      try {
        if (fs.statSync(dotGit).isDirectory()) return current;
        const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
        if (match) {
          const gitDir = path.resolve(current, match[1]!.trim());
          const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
          const at = gitDir.indexOf(marker);
          if (at !== -1) return gitDir.slice(0, at);
        }
      } catch {
        // Unreadable .git: treat the directory as the root.
      }
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(dir);
    current = parent;
  }
}

/** The central-store key for a repository root: `<basename>-<hash12>`. */
export function centralKey(root: string): string {
  const name =
    path
      .basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "repo";
  // The CANONICAL path: a repo reached through a symlink must key the same
  // database as one reached directly.
  let canonical = path.resolve(root);
  try {
    canonical = fs.realpathSync(canonical);
  } catch {
    // Not on disk yet: hash the resolved path.
  }
  const hash = createHash("sha256")
    .update(canonical)
    .digest("hex")
    .slice(0, 12);
  return `${name}-${hash}`;
}

const inRepo = (root: string) => path.join(root, STORE_DIR, STORE_FILE);

function centralPath(root: string): string {
  return path.join(policyFor(root).centralDir, centralKey(root), STORE_FILE);
}

/**
 * The database a session in `cwd` would use, or null when there is none: the
 * nearest ancestor (inclusive) holding an in-repo store; failing that, the
 * repository's central store.
 */
export function findDatabase(cwd: string): string | null {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(inRepo(dir))) return inRepo(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const central = centralPath(resolveRepoRoot(cwd));
  return fs.existsSync(central) ? central : null;
}

// ---------------------------------------------------------------------------
// Handles
// ---------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issues (
  id                  TEXT PRIMARY KEY,
  title               TEXT NOT NULL,
  description         TEXT,
  notes               TEXT,
  status              TEXT NOT NULL DEFAULT 'open',
  priority            INTEGER NOT NULL DEFAULT 2,
  issue_type          TEXT NOT NULL DEFAULT 'task',
  assignee            TEXT,
  owner               TEXT,
  acceptance_criteria TEXT,
  labels              TEXT NOT NULL DEFAULT '[]',
  metadata            TEXT NOT NULL DEFAULT '{}',
  created_at          TEXT NOT NULL,
  created_by          TEXT,
  updated_at          TEXT NOT NULL,
  updated_by          TEXT,
  closed_at           TEXT,
  close_reason        TEXT
);
CREATE INDEX IF NOT EXISTS idx_issues_status ON issues (status, priority, created_at);
CREATE TABLE IF NOT EXISTS dependencies (
  issue_id        TEXT NOT NULL,
  depends_on      TEXT NOT NULL,
  dependency_type TEXT NOT NULL DEFAULT 'blocks',
  created_at      TEXT NOT NULL,
  PRIMARY KEY (issue_id, depends_on)
);
CREATE INDEX IF NOT EXISTS idx_dependencies_depends_on ON dependencies (depends_on);
CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id   TEXT NOT NULL,
  author     TEXT,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comments_issue ON comments (issue_id, id);
`;

interface Handle {
  db: DatabaseSync;
  /** The file this handle was opened on. A database deleted and recreated
   * keeps its path but not its inode — and an open handle keeps reading the
   * deleted one forever. */
  inode: number;
}

const handles = new Map<string, Handle>();

function drop(file: string): void {
  const handle = handles.get(file);
  if (!handle) return;
  try {
    handle.db.close();
  } catch {
    // Already closed.
  }
  handles.delete(file);
}

function storedVersion(db: DatabaseSync): number | null {
  const table = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
    )
    .get();
  if (!table) return null;
  const row = db
    .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  const version = Number(row?.value);
  return Number.isFinite(version) ? version : null;
}

function open(file: string): Handle {
  const inode = fs.statSync(file).ino;
  const cached = handles.get(file);
  if (cached && cached.inode === inode) return cached;
  drop(file);

  const observer = process.env.WORKGRAPHD_MODE === "observer";
  const db = new DatabaseSync(file, { readOnly: observer });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // Checked BEFORE anything is written: a store from a newer pi-workgraph
    // may mean something else by these tables.
    const version = storedVersion(db);
    if (version !== null && version > SCHEMA_VERSION) {
      throw new StoreError(
        `${file} is a version ${version} work store; this UI reads version ` +
          `${SCHEMA_VERSION}. Update pi-workgraph-ui.`,
        "schema",
      );
    }
    if (!observer) {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec(SCHEMA);
      db.prepare(
        "INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)",
      ).run(String(SCHEMA_VERSION));
    }
  } catch (e) {
    db.close();
    throw e;
  }
  const handle = { db, inode };
  handles.set(file, handle);
  return handle;
}

/** The open store for a repo, or null when it has none. */
function existing(cwd: string): Handle | null {
  const file = findDatabase(cwd);
  return file ? open(file) : null;
}

function required(cwd: string): DatabaseSync {
  const handle = existing(cwd);
  if (!handle) {
    throw new StoreError(`No workgraph workspace in ${cwd}`, "missing");
  }
  return handle.db;
}

/** A one-off task has no store watcher. Release its local handle after use. */
export function closeLocalWorkspace(cwd: string): void {
  drop(inRepo(cwd));
}

/** Close every open handle (shutdown, tests). */
export function closeAllStores(): void {
  for (const file of [...handles.keys()]) drop(file);
}

export interface Workspace {
  /** The workspace root: the repository, or the directory itself. */
  root: string;
  databasePath: string;
  prefix: string;
  /** False when the workspace already existed (left untouched). */
  created: boolean;
}

function defaultPrefix(root: string): string {
  const raw = path
    .basename(root)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return raw.slice(0, 8) || "wg";
}

function prefixOf(db: DatabaseSync): string {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = 'prefix'")
    .get() as { value: string } | undefined;
  return row?.value ?? "wg";
}

/**
 * Create the workspace for `dir`, exactly as `workgraph_init` would. An
 * existing one is left untouched and described. In repo mode the database
 * lands at `<dir>/.workgraph/workgraph.db` with a `.gitignore` beside it
 * (the database files and pi-workgraph's `proof/` logs), so nothing is ever
 * checked in; in central mode nothing is written inside the repository at
 * all.
 */
export function initWorkspace(dir: string, local = false): Workspace {
  if (process.env.WORKGRAPHD_MODE === "observer")
    throw Error("Read-only observer");
  const here = path.resolve(dir);
  const found = findDatabase(here);
  if (found) {
    return {
      root: here,
      databasePath: found,
      prefix: prefixOf(open(found).db),
      created: false,
    };
  }
  const policy = local ? { central: false } : policyFor(resolveRepoRoot(here));
  const root = policy.central ? resolveRepoRoot(here) : here;
  const databasePath = policy.central ? centralPath(root) : inRepo(root);
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  if (policy.central) {
    fs.writeFileSync(
      path.join(path.dirname(databasePath), "repo"),
      `${root}\n`,
    );
  } else {
    fs.writeFileSync(
      path.join(path.dirname(databasePath), ".gitignore"),
      `${STORE_FILE}\n${STORE_FILE}-*\n${PROOF_DIR}/\n`,
    );
  }
  // DatabaseSync creates the file; open() needs it to exist to stat it.
  new DatabaseSync(databasePath).close();
  const { db } = open(databasePath);
  const prefix = defaultPrefix(root);
  db.prepare(
    "INSERT OR IGNORE INTO meta (key, value) VALUES ('prefix', ?)",
  ).run(prefix);
  return { root, databasePath, prefix: prefixOf(db), created: true };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

interface IssueRow {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: number;
  issue_type: string;
  assignee: string | null;
  acceptance_criteria: string | null;
  metadata: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  close_reason: string | null;
  dependency_count: number;
  dependent_count: number;
}

const SELECT_ISSUE = `
  SELECT i.id, i.title, i.description, i.status, i.priority, i.issue_type,
         i.assignee, i.acceptance_criteria, i.metadata, i.created_at,
         i.updated_at, i.closed_at, i.close_reason,
         (SELECT count(*) FROM dependencies d WHERE d.issue_id = i.id)
           AS dependency_count,
         (SELECT count(*) FROM dependencies d WHERE d.depends_on = i.id)
           AS dependent_count
    FROM issues i`;

function parseMetadata(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toIssue(row: IssueRow): StoreIssue {
  const issue: StoreIssue = {
    id: row.id,
    title: row.title,
    status: row.status,
    priority: row.priority,
    issue_type: row.issue_type,
    created_at: row.created_at,
    updated_at: row.updated_at,
    metadata: parseMetadata(row.metadata),
    dependency_count: row.dependency_count,
    dependent_count: row.dependent_count,
  };
  if (row.description !== null) issue.description = row.description;
  if (row.acceptance_criteria !== null) {
    issue.acceptance_criteria = row.acceptance_criteria;
  }
  if (row.assignee) issue.assignee = row.assignee;
  if (row.closed_at) issue.closed_at = row.closed_at;
  if (row.close_reason) issue.close_reason = row.close_reason;
  return issue;
}

/** Whether the repo has a work store at all. */
export function hasWorkspace(cwd: string): boolean {
  return findDatabase(cwd) !== null;
}

/** Every issue in the repo, oldest first; null when it has no store. */
export function listIssues(cwd: string): StoreIssue[] | null {
  const handle = existing(cwd);
  if (!handle) return null;
  const rows = handle.db
    .prepare(`${SELECT_ISSUE} ORDER BY i.rowid ASC`)
    .all() as unknown as IssueRow[];
  return rows.map(toIssue);
}

/** One issue; null when the issue (or the whole store) does not exist. */
export function showIssue(cwd: string, id: string): StoreIssue | null {
  const handle = existing(cwd);
  if (!handle) return null;
  const row = handle.db.prepare(`${SELECT_ISSUE} WHERE i.id = ?`).get(id) as
    IssueRow | undefined;
  return row ? toIssue(row) : null;
}

/**
 * A value that moves whenever ANOTHER process commits to the repo's store
 * (SQLite's `data_version`), or the store appears, disappears, or is
 * replaced. Null means no store. This is what lets the board notice a
 * coordinator's write by asking, instead of re-reading every repo on a guess.
 * This process's own writes do not move it — its callers re-read after them.
 */
export function changeToken(cwd: string): string | null {
  const handle = existing(cwd);
  if (!handle) return null;
  const row = handle.db.prepare("PRAGMA data_version").get() as {
    data_version: number;
  };
  return `${handle.inode}:${row.data_version}`;
}

/** The Inbox only needs the last proof, even on a long-running issue. */
export function latestProofStamp(cwd: string, id: string): string | undefined {
  const row = existing(cwd)
    ?.db.prepare(
      "SELECT text FROM comments WHERE issue_id = ? AND text GLOB 'workgraph-proof stamp *' ORDER BY id DESC LIMIT 1",
    )
    .get(id);
  return typeof row?.text === "string"
    ? row.text.slice("workgraph-proof stamp ".length)
    : undefined;
}

/** An issue's comments, oldest first. Empty when there are none. */
export function listComments(cwd: string, id: string): StoreComment[] {
  const handle = existing(cwd);
  if (!handle) return [];
  const rows = handle.db
    .prepare(
      "SELECT id, issue_id, author, text, created_at FROM comments WHERE issue_id = ? ORDER BY id ASC",
    )
    .all(id) as unknown as {
    id: number;
    issue_id: string;
    author: string | null;
    text: string;
    created_at: string;
  }[];
  return rows.map((row) => ({
    id: String(row.id),
    issue_id: row.issue_id,
    ...(row.author ? { author: row.author } : {}),
    text: row.text,
    created_at: row.created_at,
  }));
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

const nowIso = () => new Date().toISOString();

/** Run `fn` inside an immediate (write-locked) transaction. */
function transact<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Nothing to roll back.
    }
    throw e;
  }
}

function mustShow(cwd: string, id: string): StoreIssue {
  const issue = showIssue(cwd, id);
  if (!issue) throw new StoreError(`Issue not found: ${id}`, "missing");
  return issue;
}

export interface CreateIssueInput {
  title: string;
  description?: string;
  priority?: number;
  issueType?: string;
  /** Stamped in the same insert, so there is no window where the issue
   * exists without it. */
  metadata?: Record<string, MetadataValue>;
}

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function randomSuffix(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ID_ALPHABET[bytes[i]! % ID_ALPHABET.length];
  }
  return out;
}

/**
 * Create an issue, initializing the repo's workspace first when it has none.
 * It carries no lifecycle metadata unless the caller stamps some: an
 * unapproved issue is a draft until a human approves it.
 */
export function createIssue(
  cwd: string,
  input: CreateIssueInput,
  actor?: string,
): StoreIssue {
  const { db } = open(initWorkspace(cwd).databasePath);
  const id = transact(db, () => {
    const prefix = prefixOf(db);
    const now = nowIso();
    const insert = db.prepare(
      `INSERT OR IGNORE INTO issues
         (id, title, description, status, priority, issue_type, labels,
          metadata, created_at, created_by, updated_at, updated_by)
       VALUES (?, ?, ?, 'open', ?, ?, '[]', ?, ?, ?, ?, ?)`,
    );
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = `${prefix}-${randomSuffix(attempt < 8 ? 3 : 4)}`;
      const result = insert.run(
        candidate,
        input.title,
        input.description ?? null,
        input.priority ?? 2,
        input.issueType ?? "task",
        JSON.stringify(input.metadata ?? {}),
        now,
        actor ?? null,
        now,
        actor ?? null,
      );
      if (result.changes === 1) return candidate;
    }
    throw new StoreError("could not allocate a unique issue id");
  });
  return mustShow(cwd, id);
}

/** First-class columns a write may set. The assignee can only be CLEARED
 * here: claiming is the coordinator's job, never this server's. */
export interface IssueFields {
  title?: string;
  description?: string;
  status?: string;
  priority?: number;
  acceptance?: string;
  assignee?: null;
}

export interface IssuePatch {
  /** Merged per key; keys not named are untouched. */
  metadata?: Record<string, MetadataValue>;
  /** Metadata keys to remove. */
  unset?: string[];
  fields?: IssueFields;
}

/**
 * Change an issue in ONE statement. Metadata merge, key removal, and column
 * writes all land together or not at all — which is what makes an approval
 * (phase + class + priority) or a halt (fence + un-assign + phase) atomic
 * against a coordinator reading the same row.
 */
export function patchIssue(
  cwd: string,
  id: string,
  patch: IssuePatch,
  actor?: string,
): StoreIssue {
  const db = required(cwd);
  const sets: string[] = [];
  const values: SQLInputValue[] = [];

  const merge = patch.metadata ?? {};
  const unset = patch.unset ?? [];
  if (Object.keys(merge).length > 0 || unset.length > 0) {
    // Paths are bound, never interpolated: a metadata key is data.
    const removal =
      unset.length > 0 ? `, ${unset.map(() => "?").join(", ")}` : "";
    sets.push(
      unset.length > 0
        ? `metadata = json_remove(json_patch(metadata, ?)${removal})`
        : "metadata = json_patch(metadata, ?)",
    );
    values.push(JSON.stringify(merge), ...unset.map((key) => `$.${key}`));
  }

  const fields = patch.fields ?? {};
  if (fields.title !== undefined) {
    sets.push("title = ?");
    values.push(fields.title);
  }
  if (fields.description !== undefined) {
    sets.push("description = ?");
    values.push(fields.description);
  }
  if (fields.status !== undefined) {
    sets.push("status = ?");
    values.push(fields.status);
    // `closed_at` is what the board's Done window reads. Closing stamps it
    // once; reopening clears it.
    if (fields.status === "closed") {
      sets.push("closed_at = COALESCE(closed_at, ?)");
      values.push(nowIso());
    } else {
      sets.push("closed_at = NULL");
    }
  }
  if (fields.priority !== undefined) {
    sets.push("priority = ?");
    values.push(fields.priority);
  }
  if (fields.acceptance !== undefined) {
    sets.push("acceptance_criteria = ?");
    values.push(fields.acceptance);
  }
  if (fields.assignee === null) sets.push("assignee = NULL");

  if (sets.length > 0) {
    sets.push("updated_at = ?", "updated_by = ?");
    values.push(nowIso(), actor ?? null, id);
    const result = db
      .prepare(`UPDATE issues SET ${sets.join(", ")} WHERE id = ?`)
      .run(...values);
    if (result.changes !== 1) {
      throw new StoreError(`Issue not found: ${id}`, "missing");
    }
  }
  return mustShow(cwd, id);
}

/** Append a comment — the audit passthrough. */
export function addComment(
  cwd: string,
  id: string,
  text: string,
  actor?: string,
): void {
  const db = required(cwd);
  mustShow(cwd, id);
  db.prepare(
    "INSERT INTO comments (issue_id, author, text, created_at) VALUES (?, ?, ?, ?)",
  ).run(id, actor ?? null, text, nowIso());
}

/**
 * Permanently delete an issue, with its comments and every dependency edge
 * that touches it. Issues that depended on it are NOT deleted — they simply
 * stop being blocked by something that no longer exists.
 */
export function deleteIssue(cwd: string, id: string): void {
  const db = required(cwd);
  transact(db, () => {
    const result = db.prepare("DELETE FROM issues WHERE id = ?").run(id);
    if (result.changes !== 1) {
      throw new StoreError(`Issue not found: ${id}`, "missing");
    }
    db.prepare(
      "DELETE FROM dependencies WHERE issue_id = ? OR depends_on = ?",
    ).run(id, id);
    db.prepare("DELETE FROM comments WHERE issue_id = ?").run(id);
  });
}

// The callback must perform only synchronous store work. Never hold a
// reservation over cancellation, external commands, or an event-loop turn.
export function atomic<T>(cwd: string, fn: () => T): T {
  return transact(required(cwd), () => {
    const result = fn();
    if (result instanceof Promise)
      throw new Error("Asynchronous store transaction");
    return result;
  });
}
