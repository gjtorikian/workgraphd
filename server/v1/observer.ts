import fs from "node:fs";
import path from "node:path";
import { piAgentDir } from "../piSettings.ts";
import {
  clean,
  hash,
  Journal,
  now,
  type RecordID,
  type TraceEvent,
} from "./journal.ts";

// Only public text, explicit summaries and tool receipts. Never use reasoning
// blocks, signatures, tool images or arbitrary provider payloads.
function text(v: unknown) {
  return typeof v === "string"
    ? v
    : Array.isArray(v)
      ? v
          .filter((p) => p?.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("\n")
      : "";
}
function preview(v: any) {
  return clean(text(v?.command || v?.path || v?.query || ""), 400);
}
export function recordMessageUsage(
  journal: Journal,
  key: RecordID,
  message: any,
) {
  if (message?.role !== "assistant" || !message.usage) return;
  const usage = message.usage;
  const tokens = [
    usage.input,
    usage.output,
    usage.cacheRead,
    usage.cacheWrite,
  ].reduce(
    (n: number, value: unknown) =>
      n +
      (typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : 0),
    0,
  );
  journal.usage(
    key,
    { model: message.model, tokens, usd: usage.cost?.total },
    hash(
      "turn",
      message.timestamp,
      message.responseId,
      message.usage,
      message.content,
    ),
  );
}
export function eventsOf(v: any): TraceEvent[] {
  const msg = v?.message ?? v;
  const at = new Date(
    Number.isFinite(Date.parse(v?.timestamp))
      ? Date.parse(v.timestamp)
      : Number.isFinite(msg?.timestamp)
        ? msg.timestamp
        : Date.now(),
  ).toISOString();
  const events: TraceEvent[] = [];
  const call = String(v?.toolCallId || msg?.toolCallId || "").slice(0, 200);
  const tool = clean(String(v?.toolName || msg?.toolName || "tool"), 100);
  if (v?.type === "tool_execution_start" && call)
    events.push({
      at,
      kind: "tool-start",
      toolCallId: call,
      tool,
      summary: preview(v.args) || tool,
    });
  if (
    (v?.type === "tool_execution_end" || msg?.role === "toolResult") &&
    call
  ) {
    const result = v.result || msg;
    events.push({
      at,
      kind: "tool-end",
      toolCallId: call,
      tool,
      outcome: v.isError || msg.isError ? "failed" : "ok",
      summary: text(result.content) || "No text result",
    });
  }
  if (msg?.role === "assistant" && Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part?.type === "toolCall" && part.id && part.name)
        events.push({
          at,
          kind: "tool-start",
          toolCallId: String(part.id).slice(0, 200),
          tool: clean(String(part.name), 100),
          summary: preview(part.arguments) || "Tool requested",
        });
      if (part?.type === "text" && typeof part.text === "string")
        events.push({ at, kind: "message", summary: part.text });
      if (part?.type === "reasoning_summary" && typeof part.text === "string")
        events.push({ at, kind: "reasoning-summary", summary: part.text });
    }
  }
  return events;
}
export class Observer {
  constructor(readonly journal: Journal) {}
  child(projectId: string, x: any) {
    if (
      ![x?.issueId, x?.workflowRunId, x?.executionId, x?.role].every(
        (s) => typeof s === "string" && s.length > 0 && s.length < 512,
      )
    )
      return;
    const key = {
      projectId,
      issueId: x.issueId,
      runId: x.workflowRunId,
      executionId: x.executionId,
      role: x.role,
      leaseEpoch: Number(x.leaseEpoch) || undefined,
    };
    this.journal.observe(() => {
      if (x.usage) this.journal.usage(key, x.usage);
      if (x.message)
        eventsOf(x.message).forEach((e, index) =>
          this.journal.append(
            key,
            e,
            undefined,
            hash("message", x.message, index),
          ),
        );
      if (Array.isArray(x.tools))
        for (const t of x.tools.slice(-8)) {
          if (typeof t?.tool !== "string" || !Number.isSafeInteger(t.endMs))
            continue;
          const id = hash(key, t.tool, t.endMs);
          this.journal.append(
            key,
            {
              at: new Date(t.endMs).toISOString(),
              kind: "progress",
              tool: clean(t.tool, 100),
              summary: clean(t.tool + " " + String(t.args || ""), 400),
            },
            "working",
            id,
          );
        }
      if (x.source) this.read(key, x.source);
    });
  }
  read(key: RecordID, file: string) {
    if (
      !path.isAbsolute(file) ||
      !file.endsWith(".jsonl") ||
      file !== fs.realpathSync(file)
    )
      throw Error("Unsupported transcript");
    const root = fs.realpathSync(path.join(piAgentDir(), "sessions"));
    if (!file.startsWith(root + path.sep)) throw Error("Untrusted transcript");
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.uid !== process.getuid!())
        throw Error("Untrusted transcript");
      const source = hash(key, file, st.dev, st.ino, st.birthtimeMs);
      let start = this.journal.offset(source);
      if (start > st.size) {
        this.journal.append(key, {
          at: now(),
          kind: "gap",
          summary: "Transcript truncated",
        });
        start = 0;
      }
      const bytes = Buffer.alloc(Math.min(4 * 1024 * 1024, st.size - start));
      const size = fs.readSync(fd, bytes, 0, bytes.length, start);
      let offset = 0;
      while (offset < size) {
        const end = bytes.indexOf(10, offset);
        if (end < 0) break;
        const line = bytes.toString("utf8", offset, end);
        let events: TraceEvent[] = [];
        try {
          const entry = JSON.parse(line);
          recordMessageUsage(this.journal, key, entry?.message);
          events = eventsOf(entry);
        } catch {
          events = [
            { at: now(), kind: "gap", summary: "Invalid transcript entry" },
          ];
        }
        const next = start + end + 1;
        events.forEach((e, n) =>
          this.journal.append(
            key,
            e,
            undefined,
            hash(source, start + offset, n),
            n === events.length - 1 ? [source, next] : undefined,
          ),
        );
        if (!events.length) this.journal.checkpoint(source, next);
        offset = end + 1;
      }
      if (start + size < st.size) {
        if (offset)
          setImmediate(() => this.journal.observe(() => this.read(key, file)));
        else
          this.journal.append(key, {
            at: now(),
            kind: "gap",
            summary: "Oversized transcript line",
          });
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}
