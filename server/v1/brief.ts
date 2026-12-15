import { clean, hash, now } from "./journal.ts";
import { audit, evidence, spend } from "./quality.ts";
import { pullSummary } from "./pulls.ts";
import type { View } from "./view.ts";
import { HttpError } from "../httpError.ts";

type Snapshot = ReturnType<View["snapshot"]>;
type Card = Snapshot["issues"][number];
type Signal = ReturnType<typeof signal>;
type Change = { kind: string; summary: string };
export type Cursor = { through: number; usageThrough: number };

function signal(card: Card, verificationFailures: number) {
  const pr = card.pullRequest;
  return {
    state: card.displayState,
    attention: card.attention?.kind,
    occurrence: card.attention?.attentionId,
    verificationFailures,
    linked: pr ? hash(pr.url.toLowerCase()) : undefined,
    github: pr?.state,
    head: pr?.githubHead,
    checks: pr?.checks,
    review: pr?.reviewDecision,
    merge: pr?.mergeState,
    draft: pr?.draft,
    comments: pr?.comments,
    reviews: pr?.reviews,
  };
}

export function transitions(
  before: Signal | undefined,
  next: Signal,
  github: string,
): Change[] {
  const changes: Change[] = [];
  const add = (kind: string, summary: string) =>
    changes.push({ kind, summary });
  // Do not announce a pre-existing archive on first boot or subscription.
  if (!before && next.state === "done" && !next.attention) return changes;
  const previous = before?.linked === next.linked ? before : undefined;
  if (before && next.verificationFailures > before.verificationFailures)
    add("verification-failed", "Verification failed");
  if (next.github === "MERGED" && previous?.github !== "MERGED")
    add("merged", "Merged on GitHub");
  else {
    if (next.attention && next.occurrence !== before?.occurrence) {
      const labels: Record<string, string> = {
        verified: "Checked and reviewed locally",
        decision: "Decision requested",
        "review-ready": "Private review ready",
        "review-failed": "Private review failed",
        plan: "Plan ready for review",
        escalated: "Needs help",
        interrupted: "Work interrupted",
        halted: "Work stopped",
        delivered: "Result ready",
        unreviewed: "Waiting for review",
        draft: "Waiting to start",
      };
      add(next.attention, labels[next.attention] ?? "Needs you");
    } else if (
      next.state === "done" &&
      !next.attention &&
      (before?.state !== "done" || before.attention)
    ) {
      add("completed", "Completed");
    } else if (!next.attention && (before?.attention || !before)) {
      add("working", next.state === "ready" ? "Queued" : "In progress");
    }
    if (next.github && next.github !== "UNKNOWN" && next.github !== "MERGED") {
      if (previous?.head && next.head && previous.head !== next.head)
        add("new-head", "New commits on GitHub");
      if (
        (previous?.comments != null &&
          (next.comments ?? 0) > previous.comments) ||
        (previous?.reviews != null && (next.reviews ?? 0) > previous.reviews)
      )
        add("discussion", "New GitHub discussion");
      if (
        next.github !== previous?.github ||
        next.review !== previous?.review ||
        next.checks !== previous?.checks ||
        next.merge !== previous?.merge ||
        next.draft !== previous?.draft
      )
        add("github", github);
    } else if (next.linked && !previous) add("linked", "PR linked");
  }
  return changes;
}

// Changes contain identifiers and fixed labels only. Titles and decision
// summaries come from the current snapshot, never copied into this ledger.
export class Briefs {
  private readonly v: View;
  private pending?: ReturnType<typeof setTimeout>;
  constructor(v: View) {
    this.v = v;
    v.journal.db.exec(
      "CREATE TABLE IF NOT EXISTS brief_targets(k TEXT PRIMARY KEY,body TEXT);" +
        "CREATE TABLE IF NOT EXISTS brief_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at TEXT,p TEXT,i TEXT,body TEXT);" +
        "CREATE TABLE IF NOT EXISTS brief_cursor(id INTEGER PRIMARY KEY,through INTEGER,usage INTEGER,at TEXT);" +
        "INSERT OR IGNORE INTO brief_cursor VALUES(1,0,0,NULL);",
    );
  }
  schedule() {
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = undefined;
      this.v.journal.observe(() => this.capture());
    }, 150);
    this.pending.unref();
  }
  stop() {
    clearTimeout(this.pending);
    this.v.journal.observe(() => this.capture());
  }
  capture(snapshot = this.v.snapshot(true)) {
    const db = this.v.journal.db;
    const stale = new Set(
      snapshot.projects.filter((p) => p.stale).map((p) => p.projectId),
    );
    const read = db.prepare("SELECT body FROM brief_targets WHERE k=?");
    const save = db.prepare("INSERT OR REPLACE INTO brief_targets VALUES(?,?)");
    const add = db.prepare(
      "INSERT INTO brief_events(at,p,i,body) VALUES(?,?,?,?)",
    );
    const unavailable: string[] = [];
    for (const card of snapshot.issues) {
      const { projectId: p, issueId: i } = card.target;
      if (stale.has(p)) continue;
      const key = hash(p, i);
      const row = read.get(key);
      const old: Signal | undefined = row && JSON.parse(String(row.body));
      let failures = old?.verificationFailures ?? 0;
      try {
        const data = evidence(this.v, p, i);
        if (data)
          failures = audit(data.issue, data.comments).runs.reduce(
            (n, r) => n + r.failures.size,
            0,
          );
      } catch {
        unavailable.push(key);
      }
      const current = signal(card, failures);
      const body = JSON.stringify(current);
      if (row?.body === body) continue;
      const events = transitions(old, current, pullSummary(card.pullRequest));
      db.exec("BEGIN IMMEDIATE");
      try {
        save.run(key, body);
        for (const e of events) add.run(snapshot.asOf, p, i, JSON.stringify(e));
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
    return { stale: stale.size, unavailable: unavailable.length };
  }
  private max() {
    const row = this.v.journal.db
      .prepare(
        "SELECT coalesce((SELECT max(seq) FROM brief_events), 0) AS seq, coalesce((SELECT max(seq) FROM model_usage), 0) AS usage",
      )
      .get()!;
    return { through: Number(row.seq), usageThrough: Number(row.usage) };
  }
  read(hours = 0) {
    const v = this.v,
      db = v.journal.db;
    const snapshot = v.snapshot(true);
    const warnings = this.capture(snapshot);
    const last = db.prepare("SELECT * FROM brief_cursor WHERE id=1").get()!;
    const since = hours
      ? new Date(Date.parse(snapshot.asOf) - hours * 3600000).toISOString()
      : null;
    const projects = new Map(
      snapshot.projects.map((p) => [p.projectId, p.name]),
    );
    const targets = new Map(
      snapshot.issues.map((c) => [
        hash(c.target.projectId, c.target.issueId),
        c,
      ]),
    );
    const info = (c: Card) => {
      const { projectId, issueId } = c.target;
      return {
        projectId,
        issueId,
        project: projects.get(projectId) ?? "Tasks",
        title: v.journal.metadataOnly.has(projectId)
          ? "Metadata only"
          : clean(c.title, 180),
      };
    };
    const needs = snapshot.issues.flatMap((c) =>
      c.attention
        ? [
            {
              ...info(c),
              kind: c.attention.kind,
              summary: v.journal.metadataOnly.has(c.target.projectId)
                ? "Metadata only"
                : clean(c.attention.summary, 300),
            },
          ]
        : [],
    );
    const updates = new Map<
      string,
      ReturnType<typeof info> & { at: string; changes: Change[] }
    >();
    for (const row of db
      .prepare(
        "SELECT * FROM brief_events WHERE seq>? AND at>=? ORDER BY seq DESC",
      )
      .all(hours ? 0 : Number(last.through), since ?? "")) {
      const k = hash(row.p, row.i),
        card = targets.get(k);
      if (!card) continue;
      const change: Change = JSON.parse(String(row.body));
      let update = updates.get(k);
      if (!update) {
        update = { ...info(card), at: String(row.at), changes: [] };
        updates.set(k, update);
      }
      // Keep only the newest state for each signal. Unresolved questions
      // are always shown separately, even after the brief has been read.
      if (change.kind === "working" && update.changes.length) continue;
      if (!update.changes.some((e) => e.kind === change.kind))
        update.changes.push(change);
    }
    return {
      hostId: v.hostId,
      asOf: snapshot.asOf,
      since: since ?? last.at,
      cursor: this.max(),
      needs,
      updates: [...updates.values()],
      working: snapshot.issues.filter(
        (c) => !c.attention && c.displayState !== "done",
      ).length,
      notices: snapshot.notices.length,
      ...warnings,
      cost: spend(v.journal, hours ? 0 : Number(last.usage), since ?? ""),
    };
  }
  mark(cursor: Cursor) {
    const max = this.max();
    if (cursor.through > max.through || cursor.usageThrough > max.usageThrough)
      throw new HttpError(409, "Unknown brief. Refresh and try again.");
    const db = this.v.journal.db;
    // Two clients can acknowledge in either order. A late acknowledgement
    // cannot move backwards or consume work that arrived after the preview.
    db.prepare(
      "UPDATE brief_cursor SET through=max(through,?),usage=max(usage,?),at=? WHERE id=1 AND (at IS NULL OR through<? OR usage<?)",
    ).run(
      cursor.through,
      cursor.usageThrough,
      now(),
      cursor.through,
      cursor.usageThrough,
    );
    return { hostId: this.v.hostId, marked: true };
  }
}
