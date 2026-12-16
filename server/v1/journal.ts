import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { RunActivityEntry } from "../../shared/types.ts";
import type { PushTarget } from "./push.ts";
import { HttpError } from "../httpError.ts";
export function hash(...items: unknown[]) {
  return createHash("sha256")
    .update(
      JSON.stringify(items, (_, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              ),
            )
          : v,
      ),
    )
    .digest("hex")
    .slice(0, 40);
}
export function clean(t: string, n = 4096) {
  return stripVTControlCharacters(t)
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
      "[redacted]",
    )
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(
      /(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[\w-]{6,}/g,
      "[redacted]",
    )
    .replace(
      /(bearer\s+|(?:password|authorization|secret|token|api[_-]?key|cookie)["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s"',;]+/gi,
      "$1[redacted]",
    )
    .slice(0, n);
}
export const now = () => new Date().toISOString();
export type Change = {
  topic: string;
  projectId?: string;
  commandId?: string;
  traceId?: string;
};
export interface Target {
  projectId: string;
  issueId: string;
  version: string;
}
export interface RecordID {
  projectId: string;
  issueId: string;
  runId: string;
  executionId: string;
  role: string;
  model?: string;
  leaseEpoch?: number;
  thinkingLevel?: string;
}
export interface TraceEvent {
  at: string;
  kind: string;
  summary: string;
  tool?: string;
  toolCallId?: string;
  durationMs?: number;
  outcome?: string;
}
export interface Result {
  projectId: string;
  issueId?: string;
  outcome: string;
  sourceRef?: string;
  started?: boolean;
  traceId?: string;
}
export interface Receipt {
  hostId: string;
  commandId: string;
  state: "pending" | "applied" | "partial" | "rejected" | "unknown";
  summary: string;
  pushTarget?: PushTarget;
  mergeTarget?: {
    projectId: string;
    issueId: string;
    url: string;
    headSha: string;
  };
  results: Result[];
  warnings: string[];
}
export const settled: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "interrupted",
  "finished",
]);
export class Journal {
  db: DatabaseSync;
  degraded = false;
  constructor(
    file: string,
    public change: (c: Change) => void,
    readonly metadataOnly: ReadonlySet<string> = new Set(),
  ) {
    const db = (this.db = new DatabaseSync(file));
    db.exec(
      "PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA busy_timeout=3000;" +
        "CREATE TABLE IF NOT EXISTS stops(id TEXT PRIMARY KEY);" +
        "CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,digest TEXT,scope TEXT,body TEXT,status INTEGER,code TEXT,resolution TEXT);" +
        "CREATE TABLE IF NOT EXISTS traces(id TEXT PRIMARY KEY,p TEXT,i TEXT,body TEXT,seq INTEGER DEFAULT 0,first INTEGER DEFAULT 1,settled INTEGER DEFAULT 0);" +
        "CREATE INDEX IF NOT EXISTS issues ON traces(p,i);" +
        "CREATE TABLE IF NOT EXISTS model_usage(seq INTEGER PRIMARY KEY AUTOINCREMENT,trace TEXT,source TEXT,p TEXT,i TEXT,run TEXT,role TEXT,model TEXT,tokens INTEGER,usd REAL,at TEXT,UNIQUE(trace,source));" +
        "CREATE INDEX IF NOT EXISTS usage_target ON model_usage(p,i,run);" +
        "CREATE TABLE IF NOT EXISTS events(id TEXT,seq INTEGER,source TEXT,at TEXT,body TEXT,PRIMARY KEY(id,seq),UNIQUE(id,source));" +
        "CREATE INDEX IF NOT EXISTS age ON events(at);" +
        "CREATE TABLE IF NOT EXISTS expired_sources(id TEXT,source TEXT,PRIMARY KEY(id,source)) WITHOUT ROWID;" +
        "CREATE TRIGGER IF NOT EXISTS remember_expiration BEFORE DELETE ON events BEGIN INSERT OR IGNORE INTO expired_sources VALUES(OLD.id,OLD.source); END;" +
        "CREATE TABLE IF NOT EXISTS requests(p TEXT,i TEXT,run TEXT,id TEXT,body TEXT,PRIMARY KEY(p,i,run,id));" +
        "CREATE TABLE IF NOT EXISTS checkpoints(id TEXT PRIMARY KEY,offset INTEGER);" +
        "CREATE TABLE IF NOT EXISTS occurrence(id TEXT PRIMARY KEY,reason TEXT,uid TEXT);",
    );
    db.exec(
      "UPDATE receipts SET body=json_set(body,'$.state','unknown','$.summary','Interrupted. Inspect effect before retrying.'),status=409, code='unknown' WHERE json_extract(body,'$.state')='pending'",
    );
    this.prune();
  }
  pauses() {
    return new Set(
      this.db
        .prepare("SELECT id FROM stops")
        .all()
        .map((x) => String(x.id)),
    );
  }
  pause(id: string, on: boolean) {
    this.db
      .prepare(
        on
          ? "INSERT OR IGNORE INTO stops VALUES(?)"
          : "DELETE FROM stops WHERE id=?",
      )
      .run(id);
  }
  attention(id: string, reason: string | null) {
    const row = this.db
      .prepare("SELECT reason,uid FROM occurrence WHERE id=?")
      .get(id);
    if (row?.reason === reason) return String(row.uid);
    if (!reason) {
      if (row) this.db.prepare("DELETE FROM occurrence WHERE id=?").run(id);
      return;
    }
    const uid = randomUUID();
    this.db
      .prepare("INSERT OR REPLACE INTO occurrence VALUES(?,?,?)")
      .run(id, reason, uid);
    return uid;
  }
  receipt(id: string) {
    const r = this.db.prepare("SELECT * FROM receipts WHERE id=?").get(id);
    return (
      r && {
        ...r,
        body: {
          ...JSON.parse(String(r.body)),
          ...(r.resolution ? { resolution: String(r.resolution) } : {}),
        } as Receipt,
        scope: String(r.scope),
        status: Number(r.status),
        digest: String(r.digest),
        code: String(r.code),
      }
    );
  }
  unknown() {
    return this.db
      .prepare(
        "SELECT id,scope FROM receipts WHERE resolution IS NULL AND json_extract(body,'$.state')='unknown'",
      )
      .all();
  }
  reserve(body: Receipt, digest: string, scope: string) {
    if (this.unknown().some((x) => x.scope === scope))
      throw new HttpError(409, "Reconcile an earlier uncertain effect first");
    this.db
      .prepare("INSERT INTO receipts VALUES(?,?,?,?,202,NULL,NULL)")
      .run(body.commandId, digest, scope, JSON.stringify(body));
  }
  // Claim a queued delivery once. An interruption from here on is treated
  // like any other uncertain external write, never an automatic retry.
  beginPush(r: Receipt) {
    const claimed = this.db
      .prepare(
        "UPDATE receipts SET body=json_set(body,'$.state','pending'),status=202 WHERE id=? AND json_extract(body,'$.state')='applied' AND json_extract(body,'$.pushTarget.binding')=?",
      )
      .run(r.commandId, r.pushTarget!.binding!);
    if (!claimed.changes) return false;
    r.state = "pending";
    return true;
  }
  pinPush(r: Receipt, target: PushTarget) {
    r.pushTarget = target;
    if (
      !this.db
        .prepare(
          "UPDATE receipts SET body=? WHERE id=? AND json_extract(body,'$.state')='pending'",
        )
        .run(JSON.stringify(r), r.commandId).changes
    )
      throw new HttpError(409, "Push authorization changed. Nothing pushed.");
  }
  pinMerge(r: Receipt, target: NonNullable<Receipt["mergeTarget"]>) {
    r.mergeTarget = target;
    this.db
      .prepare(
        "UPDATE receipts SET body=? WHERE id=? AND json_extract(body,'$.state')='pending'",
      )
      .run(JSON.stringify(r), r.commandId);
  }
  finish(r: Receipt, status = 200, code = "") {
    this.db
      .prepare("UPDATE receipts SET body=?,status=?,code=? WHERE id=?")
      .run(JSON.stringify(r), status, code, r.commandId);
    this.change({ topic: "receipt", commandId: r.commandId });
  }
  observe(fn: () => void) {
    try {
      fn();
    } catch {
      this.degraded = true;
    }
  }
  // Store only usage counters, independently of expiring transcript previews.
  // A final child aggregate replaces per-turn transcript observations. A
  // repeated child completion or replayed JSONL message contributes once.
  usage(
    key: RecordID,
    value: { model?: unknown; tokens?: unknown; usd?: unknown },
    source = "total",
  ) {
    const { projectId: p, issueId: i, runId, executionId } = key;
    const trace = hash(p, i, runId, executionId);
    const model =
      typeof value.model === "string" ? clean(value.model, 200) : null;
    const tokens =
      typeof value.tokens === "number" &&
      Number.isSafeInteger(value.tokens) &&
      value.tokens > 0
        ? value.tokens
        : null;
    const usd =
      typeof value.usd === "number" &&
      Number.isFinite(value.usd) &&
      value.usd > 0
        ? value.usd
        : null;
    if (!tokens && !usd) return;
    const db = this.db;
    if (
      db
        .prepare("SELECT 1 FROM model_usage WHERE trace=? AND source='total'")
        .get(trace)
    )
      return;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (source === "total")
        db.prepare("DELETE FROM model_usage WHERE trace=?").run(trace);
      db.prepare(
        "INSERT OR IGNORE INTO model_usage(trace,source,p,i,run,role,model,tokens,usd,at) VALUES(?,?,?,?,?,?,?,?,?,?)",
      ).run(
        trace,
        source,
        p,
        i,
        runId,
        clean(key.role, 100),
        model,
        tokens,
        usd,
        now(),
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  activity(projectId: string, e: RunActivityEntry) {
    if (!e.issueId || !e.workflowRunId) return;
    if (!e.executionId) {
      if (e.requestId)
        this.observe(() => {
          const values = [
            projectId,
            e.issueId!,
            e.workflowRunId!,
            e.requestId!,
          ];
          const traceId = hash("request", ...values);
          const body = {
            traceId,
            runId: e.workflowRunId,
            role: e.role || "worker",
            state: e.executionState ?? "requested",
            coverage: "unavailable",
            startedAt: e.at,
            leaseEpoch: e.leaseEpoch,
            summary: this.metadataOnly.has(projectId)
              ? "Metadata only"
              : clean(e.summary),
            coverageReason: "No child execution has been reported.",
          };
          this.db
            .prepare("INSERT OR REPLACE INTO requests VALUES(?,?,?,?,?)")
            .run(...values, JSON.stringify(body));
        });
      return;
    }
    const key = {
      projectId,
      issueId: e.issueId,
      runId: e.workflowRunId,
      executionId: e.executionId,
      role: e.role || "worker",
      model: e.model,
      leaseEpoch: e.leaseEpoch,
    };
    this.observe(() => {
      if (e.requestId) {
        const values = [projectId, key.issueId, key.runId, e.requestId];
        const row = this.db
          .prepare(
            "SELECT body FROM requests WHERE p=? AND i=? AND run=? AND id=?",
          )
          .get(...values);
        if (row) {
          const request = JSON.parse(String(row.body));
          this.append(
            key,
            {
              at: request.startedAt,
              kind: "lifecycle",
              summary: request.summary,
            },
            "requested",
            hash(values),
          );
          this.db
            .prepare(
              "DELETE FROM requests WHERE p=? AND i=? AND run=? AND id=?",
            )
            .run(...values);
        }
      }
      this.append(
        key,
        {
          at: e.at,
          kind:
            e.kind === "tool"
              ? "progress"
              : e.kind === "turn"
                ? "lifecycle"
                : e.kind,
          summary: e.summary,
        },
        e.executionState,
        hash(e),
      );
    });
  }
  append(
    key: RecordID,
    e: TraceEvent,
    state?: string,
    source = randomUUID() as string,
    checkpoint?: [string, number],
  ) {
    const { projectId: p, issueId: i, runId, executionId } = key;
    const id = hash(p, i, runId, executionId);
    const db = this.db;
    let inserted = false;
    // A multi-PR command inserts every task and its first event together.
    const nested = db.isTransaction;
    if (!nested) db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare("SELECT * FROM traces WHERE id=?").get(id);
      const old = row ? JSON.parse(String(row.body)) : undefined;
      const seq = Number(row?.seq ?? 0) + 1;
      const summary = this.metadataOnly.has(p)
        ? "Metadata only"
        : Buffer.from(clean(e.summary))
            .subarray(0, 4096)
            .toString("utf8")
            .replace(/�$/, "");
      const saved = {
        ...e,
        seq,
        summary,
        truncated: Buffer.byteLength(e.summary) > 4096 || undefined,
      };
      if (e.kind === "tool-end" && e.toolCallId) {
        const start = db
          .prepare(
            "SELECT at FROM events WHERE id=? AND json_extract(body,'$.toolCallId')=? AND json_extract(body,'$.kind')='tool-start' ORDER BY seq DESC LIMIT 1",
          )
          .get(id, e.toolCallId);
        if (start)
          saved.durationMs = Math.max(
            0,
            Date.parse(e.at) - Date.parse(String(start.at)),
          );
      }
      if (
        !db
          .prepare("SELECT 1 FROM expired_sources WHERE id=? AND source=?")
          .get(id, source) &&
        db
          .prepare("INSERT OR IGNORE INTO events VALUES(?,?,?,?,?)")
          .run(id, seq, source, e.at, JSON.stringify(saved)).changes
      ) {
        inserted = true;
        const trace = {
          traceId: id,
          runId,
          executionId,
          role: key.role,
          coverage: "partial",
          coverageReason: this.metadataOnly.has(p)
            ? "Project records metadata only"
            : "Only recorded milestones and public tool events are available.",
          startedAt: e.at,
          ...old,
          model: key.model ?? old?.model,
          leaseEpoch: key.leaseEpoch ?? old?.leaseEpoch,
          thinkingLevel: key.thinkingLevel ?? old?.thinkingLevel,
        };
        // Only count inserted events, never replayed or duplicate records.
        if (e.kind === "tool-start" && !row?.settled) {
          trace.toolCalls = (old?.toolCalls ?? 0) + 1;
          if (
            e.tool &&
            !this.metadataOnly.has(p) &&
            (!old || e.at >= old.lastActivityAt)
          )
            trace.lastTool = clean(e.tool, 80);
        }
        if (!old || (e.at >= old.lastActivityAt && !row?.settled))
          Object.assign(trace, {
            state: state || old?.state || "unknown",
            lastActivityAt: e.at,
            summary: saved.summary,
          });
        if (old && e.at < old.startedAt) trace.startedAt = e.at;
        db.prepare(
          "INSERT INTO traces(id,p,i,body,seq,settled) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,seq=excluded.seq,settled=excluded.settled",
        ).run(id, p, i, JSON.stringify(trace), seq, +settled.has(trace.state));
      }
      if (checkpoint) this.checkpoint(...checkpoint);
      if (!nested) db.exec("COMMIT");
    } catch (e) {
      if (!nested) db.exec("ROLLBACK");
      throw e;
    }
    if (inserted && !nested)
      this.change({ topic: "trace", traceId: id, projectId: p });
    return id;
  }
  offset(id: string) {
    return Number(
      this.db.prepare("SELECT offset FROM checkpoints WHERE id=?").get(id)
        ?.offset ?? 0,
    );
  }
  checkpoint(id: string, offset: number) {
    this.db
      .prepare("INSERT OR REPLACE INTO checkpoints VALUES(?,?)")
      .run(id, offset);
  }
  executions(p: string, i: string) {
    return this.db
      .prepare(
        "SELECT body FROM (SELECT body FROM traces WHERE p=? AND i=? UNION ALL SELECT body FROM requests WHERE p=? AND i=?) ORDER BY json_extract(body,'$.startedAt') DESC",
      )
      .all(p, i, p, i)
      .map((x) => JSON.parse(String(x.body)));
  }
  page(id: string, after: number, limit: number) {
    const t = this.db.prepare("SELECT * FROM traces WHERE id=?").get(id);
    if (!t) {
      const row = this.db
        .prepare(
          "SELECT body FROM requests WHERE json_extract(body,'$.traceId')=?",
        )
        .get(id);
      if (row) {
        const req = JSON.parse(String(row.body));
        return {
          traceId: id,
          events: after
            ? []
            : [
                {
                  seq: 1,
                  at: req.startedAt,
                  kind: "lifecycle",
                  summary: req.summary,
                },
              ],
          nextAfter: 1,
          hasMore: false,
          settled: true,
        };
      }
    }
    if (!t) throw new HttpError(404, "No such trace");
    if (after + 1 < Number(t.first))
      throw Object.assign(new HttpError(410, "History expired"), {
        earliestSeq: Number(t.first),
      });
    const events = this.db
      .prepare(
        "SELECT body FROM events WHERE id=? AND seq>? ORDER BY seq LIMIT ?",
      )
      .all(id, after, limit)
      .map((x) => JSON.parse(String(x.body)));
    const nextAfter = events.at(-1)?.seq ?? after;
    return {
      traceId: id,
      events,
      nextAfter,
      hasMore: nextAfter < Number(t.seq),
      settled: !!t.settled,
    };
  }
  prune(cutoff = Date.now() - 30 * 86400000, max = 1024 ** 3) {
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "DELETE FROM requests WHERE json_extract(body,'$.startedAt')<?",
      ).run(new Date(cutoff).toISOString());
      db.prepare("DELETE FROM events WHERE at<?").run(
        new Date(cutoff).toISOString(),
      );
      const size = Number(
        db
          .prepare("SELECT sum(length(cast(body AS blob))) AS n FROM events")
          .get()?.n ?? 0,
      );
      if (size > max)
        db.prepare(
          "DELETE FROM events WHERE rowid IN (SELECT rowid FROM (SELECT rowid,sum(length(cast(body AS blob))) OVER(ORDER BY rowid DESC) AS n FROM events) WHERE n>?)",
        ).run(max);
      db.exec(
        "UPDATE traces SET first=coalesce((SELECT min(seq) FROM events WHERE events.id=traces.id),seq+1);UPDATE traces SET body=json_set(json_remove(body,'$.summary'),'$.coverage','expired','$.coverageReason','Earlier events expired') WHERE first>1;COMMIT",
      );
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  close() {
    this.db.close();
  }
}
