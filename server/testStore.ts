/**
 * Test-only: scratch repos with a REAL work store in them.
 *
 * Tests for anything that reads or writes issues run against an actual
 * SQLite database in a temp directory — the store is fast enough that a fake
 * would only be a second, less honest implementation of it. What a fake was
 * good for (forcing a failure, observing each individual write) is done here
 * with what SQLite already has: a second connection stands in for another
 * process, and triggers record or sabotage writes from inside the database.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  closeAllStores,
  createIssue,
  initWorkspace,
  showIssue,
  type MetadataValue,
  type StoreIssue,
} from "./store.ts";

/** Preload only in a disposable daemon. Real host pressure must not stall
 * a simulated review. Place a busy file in the sandbox to test recovery. */
export function writeTestCapacity(root: string): string {
  const preload = path.join(root, "test-capacity.mjs");
  fs.writeFileSync(
    preload,
    `
    import os from "node:os";
    import fs from "node:fs";
    let tick=0;
    os.cpus=()=>[{times:{user:++tick,idle:tick*9,sys:0,nice:0,irq:0}}];
    os.availableParallelism=()=>14;
    os.totalmem=()=>1000;
    process.constrainedMemory=()=>0;
    process.availableMemory=()=>fs.existsSync(${JSON.stringify(path.join(root, "busy"))})?150:350;
  `,
  );
  return preload;
}

export interface Scratch {
  /** The temp root; removed by `cleanup`. */
  root: string;
  /** Pi's agent dir for this test (`PWUI_PI_HOME`), empty to start with. */
  piHome: string;
  /** A fresh directory under the root. No store until something creates one. */
  repo(name?: string): string;
  cleanup(): void;
}

/** A temp root with its own Pi home, so no test reads the real settings. */
export function scratch(): Scratch {
  // realpath: macOS hands out /var/… tmp paths that resolve to /private/var/….
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pwui-test-")),
  );
  const piHome = path.join(root, "pi-home");
  fs.mkdirSync(piHome);
  const saved = {
    home: process.env.PWUI_PI_HOME,
    store: process.env.WORKGRAPH_STORE,
  };
  process.env.PWUI_PI_HOME = piHome;
  delete process.env.WORKGRAPH_STORE;
  let count = 0;
  return {
    root,
    piHome,
    repo(name = `repo-${++count}`) {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    cleanup() {
      closeAllStores();
      if (saved.home === undefined) delete process.env.PWUI_PI_HOME;
      else process.env.PWUI_PI_HOME = saved.home;
      if (saved.store === undefined) delete process.env.WORKGRAPH_STORE;
      else process.env.WORKGRAPH_STORE = saved.store;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Run SQL on a second connection — what another process would do. */
export function sql(dir: string, statement: string): void {
  const db = new DatabaseSync(initWorkspace(dir).databasePath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(statement);
  } finally {
    db.close();
  }
}

/** Read rows on a second connection. */
export function query<T>(dir: string, statement: string): T[] {
  const db = new DatabaseSync(initWorkspace(dir).databasePath);
  try {
    return db.prepare(statement).all() as unknown as T[];
  } finally {
    db.close();
  }
}

export interface Seed {
  title?: string;
  description?: string;
  priority?: number;
  status?: string;
  acceptance?: string;
  /** Only a coordinator's claim sets this in real life. */
  assignee?: string;
  metadata?: Record<string, MetadataValue>;
}

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Put one issue in the repo's store exactly as described; returns its id. */
export function seed(dir: string, input: Seed = {}): string {
  const { id } = createIssue(dir, {
    title: input.title ?? "t",
    description: input.description,
    priority: input.priority,
    metadata: input.metadata,
  });
  const sets: string[] = [];
  if (input.status) {
    sets.push(`status = ${quote(input.status)}`);
    if (input.status === "closed") {
      sets.push(`closed_at = ${quote(new Date().toISOString())}`);
    }
  }
  if (input.acceptance) {
    sets.push(`acceptance_criteria = ${quote(input.acceptance)}`);
  }
  if (input.assignee) sets.push(`assignee = ${quote(input.assignee)}`);
  if (sets.length > 0) {
    sql(dir, `UPDATE issues SET ${sets.join(", ")} WHERE id = ${quote(id)}`);
  }
  return id;
}

/** The issue as stored right now; throws when it is gone. */
export function stored(dir: string, id: string): StoreIssue {
  const issue = showIssue(dir, id);
  if (!issue) throw new Error(`expected ${id} to exist`);
  return issue;
}

/** Lifecycle metadata for an issue in `phase`. */
export function lifecycle(
  phase: string,
  extra: Record<string, MetadataValue> = {},
): Record<string, MetadataValue> {
  return { workgraph_lifecycle_version: 1, workgraph_phase: phase, ...extra };
}

/** A lease held by `holder`, live unless `expiresInMs` is negative. */
export function lease(
  holder = "workgraph-run/test",
  expiresInMs = 300_000,
  epoch = 1,
): Record<string, MetadataValue> {
  return {
    lease_holder: holder,
    lease_epoch: epoch,
    lease_expires_at: new Date(Date.now() + expiresInMs).toISOString(),
  };
}

export interface RecordedWrite {
  metadata: Record<string, unknown>;
  status: string;
  priority: number;
  assignee: string | null;
  acceptance: string | null;
  description: string | null;
  updatedBy: string | null;
}

/**
 * Record every UPDATE to the repo's issues from now on, as the row looked
 * right after each one. This is how a test proves a change landed in ONE
 * write: an approval that stamped its keys one at a time shows up here as a
 * row a coordinator could have read half-approved.
 */
export function recordWrites(dir: string): () => RecordedWrite[] {
  sql(
    dir,
    `CREATE TABLE IF NOT EXISTS test_writes (
       n INTEGER PRIMARY KEY AUTOINCREMENT, metadata TEXT, status TEXT,
       priority INTEGER, assignee TEXT, acceptance TEXT, description TEXT,
       updated_by TEXT);
     CREATE TRIGGER IF NOT EXISTS test_record AFTER UPDATE ON issues BEGIN
       INSERT INTO test_writes
         (metadata, status, priority, assignee, acceptance, description, updated_by)
       VALUES (NEW.metadata, NEW.status, NEW.priority, NEW.assignee,
               NEW.acceptance_criteria, NEW.description, NEW.updated_by);
     END;`,
  );
  return () =>
    query<{
      metadata: string;
      status: string;
      priority: number;
      assignee: string | null;
      acceptance: string | null;
      description: string | null;
      updated_by: string | null;
    }>(dir, "SELECT * FROM test_writes ORDER BY n").map((row) => ({
      metadata: JSON.parse(row.metadata) as Record<string, unknown>,
      status: row.status,
      priority: row.priority,
      assignee: row.assignee,
      acceptance: row.acceptance,
      description: row.description,
      updatedBy: row.updated_by,
    }));
}

/**
 * Make another writer win: right after the next write that sets `phase`,
 * the issue's phase is overwritten with `stolenPhase` — a coordinator
 * claiming the issue in the instant after an approval, made deterministic.
 */
export function stealAfter(
  dir: string,
  phase: string,
  stolenPhase: string,
): void {
  sql(
    dir,
    `CREATE TRIGGER test_steal AFTER UPDATE ON issues
       WHEN json_extract(NEW.metadata, '$.workgraph_phase') = ${quote(phase)}
     BEGIN
       UPDATE issues
          SET metadata = json_patch(metadata, json_object('workgraph_phase', ${quote(stolenPhase)}))
        WHERE id = NEW.id;
     END;`,
  );
}

/** Make every comment insert fail, as a broken audit surface would. */
export function breakComments(dir: string): void {
  sql(
    dir,
    `CREATE TRIGGER test_no_comments BEFORE INSERT ON comments BEGIN
       SELECT RAISE(FAIL, 'comment surface is down');
     END;`,
  );
}

/** Overwrite metadata keys on a second connection — a coordinator's write
 * landing while this server is mid-operation. */
export function writeElsewhere(
  dir: string,
  id: string,
  metadata: Record<string, MetadataValue>,
): void {
  sql(
    dir,
    `UPDATE issues SET metadata = json_patch(metadata, ${quote(JSON.stringify(metadata))}) WHERE id = ${quote(id)}`,
  );
}

/**
 * Record the ORDER of issue writes and comments from now on, as short labels:
 * `issue:<phase>` for each UPDATE and `comment:<prefix kind>` for each comment
 * (the text before its JSON payload). For the cases where which came first is
 * the whole point — an instruction must be on record before the write that
 * lets a worker act on it.
 */
export function recordSequence(dir: string): () => string[] {
  sql(
    dir,
    `CREATE TABLE IF NOT EXISTS test_sequence (
       n INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT);
     CREATE TRIGGER IF NOT EXISTS test_sequence_issue AFTER UPDATE ON issues BEGIN
       INSERT INTO test_sequence (what)
       VALUES ('issue:' || COALESCE(json_extract(NEW.metadata, '$.workgraph_phase'), 'none'));
     END;
     CREATE TRIGGER IF NOT EXISTS test_sequence_comment AFTER INSERT ON comments BEGIN
       INSERT INTO test_sequence (what)
       VALUES ('comment:' || substr(NEW.text, 1, instr(NEW.text || ' {', ' {') - 1));
     END;`,
  );
  return () =>
    query<{ what: string }>(
      dir,
      "SELECT what FROM test_sequence ORDER BY n",
    ).map((row) => row.what);
}
