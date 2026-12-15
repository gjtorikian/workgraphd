import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HttpError } from "./httpError.ts";
import { piAgentDir } from "./piSettings.ts";
import type { SlackRef } from "./slack.ts";

// Slack timestamps are decimal strings. Bound a reply lookup to its exact
// microsecond, without losing digits to JavaScript's floating point numbers.
export function slackReadArgs(ref: SlackRef) {
  const args = {
    channel_id: ref.channel,
    message_ts: ref.threadTs ?? ref.ts,
    response_format: "detailed",
  };
  if (!ref.threadTs || ref.threadTs === ref.ts) return { ...args, limit: 1 };
  function adjacent(delta: bigint) {
    const digits = (BigInt(ref.ts.replace(".", "")) + delta)
      .toString()
      .padStart(7, "0");
    return digits.slice(0, -6) + "." + digits.slice(-6);
  }
  return { ...args, oldest: adjacent(-1n), latest: adjacent(1n), limit: 3 };
}

const unverifiable =
  "Pi could not verify the linked Slack message. Use Copy link on the exact post or reply.";
const incomplete =
  "Pi could not read the complete Slack thread. Nothing imported.";

// Detailed MCP responses include a channel header and timestamped messages.
// A thread parent may accompany replies, including on a continuation page.
function pageMessages(ref: SlackRef, messages: string) {
  const lines = messages.split(/\r?\n/);
  const channel = /^Channel: .+ \(([A-Z][A-Z0-9]+)\)$/.exec(lines[0] ?? "");
  if (channel?.[1] !== ref.channel) throw new HttpError(409, unverifiable);
  const rows = new Map<string, { author: string; text: string }>();
  let author = "";
  for (let n = 1; n < lines.length; n++) {
    const line = lines[n]!.trimStart();
    if (line.startsWith("From: ")) {
      if (author) throw new HttpError(409, unverifiable);
      author = line.slice(6).trim();
    }
    const ts = /^(?:Message|Reply) TS: (\d+\.\d{6})$/.exec(line)?.[1];
    if (!ts) {
      if (/^(?:>|(?:Message|Reply) TS:|Channel:)/.test(line))
        throw new HttpError(409, unverifiable);
      continue;
    }
    if (!author || rows.has(ts)) throw new HttpError(409, unverifiable);
    const body = [];
    // Slack may quote each line or only the start of the message. Keep
    // paragraph breaks and code indentation, stopping at the next envelope.
    while (n + 1 < lines.length) {
      const next = lines[n + 1]!;
      if (/^\s*>/.test(next)) body.push(next.replace(/^\s*> ?/, ""));
      else if (
        !body.length ||
        /^\s*(?:=== .+ ===|From: |(?:Message|Reply) TS:|Channel:|No (?:thread )?replies\b|Reactions:|Replies:|Showing \d+)/.test(
          next,
        )
      )
        break;
      else body.push(next);
      n++;
    }
    rows.set(ts, { author, text: body.join("\n").trim() });
    author = "";
  }
  if (author) throw new HttpError(409, unverifiable);
  return rows;
}

export function linkedSlackMessage(ref: SlackRef, messages: string) {
  const row = pageMessages(ref, messages).get(ref.ts);
  if (!row) throw new HttpError(409, unverifiable);
  if (!row.text)
    throw new HttpError(409, "No readable text in the linked Slack message.");
  return row.text;
}

type Page = { messages: string; pagination?: unknown };
type ReadArgs = {
  channel_id: string;
  message_ts: string;
  response_format: string;
  limit: number;
  cursor?: string;
};

// Only provider pagination metadata may supply a cursor. Never interpret the
// contents of a Slack post as a request for more data.
function nextCursor(info: unknown): string | undefined {
  if (typeof info === "string") {
    if (
      /^(?:there are )?no more (?:messages|replies)(?: in this thread)?\.?$/i.test(
        info.trim(),
      )
    )
      return;
    const match =
      /\b(?:next[_ ]?)?cursor(?:\s+value)?["'`]?\s*(?:[:=]|\bis\b)\s*["'`]?([A-Za-z0-9_+/=-]+)/i.exec(
        info,
      );
    if (match) return match[1];
  } else if (info && typeof info === "object" && "next_cursor" in info) {
    if (info.next_cursor === "" || info.next_cursor === null) return;
    if (typeof info.next_cursor === "string") return info.next_cursor;
  }
  throw new HttpError(409, incomplete);
}

export async function readSlackThread(ref: SlackRef, read = readPage) {
  const parent = ref.threadTs ?? ref.ts;
  const rows = new Map<string, { author: string; text: string }>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await read({
      channel_id: ref.channel,
      message_ts: parent,
      response_format: "detailed",
      limit: 1000,
      cursor,
    });
    const before = rows.size;
    for (const [ts, row] of pageMessages(ref, page.messages)) {
      const prior = rows.get(ts);
      if (prior && prior.text !== row.text)
        throw new HttpError(409, incomplete);
      rows.set(ts, row);
    }
    if (rows.size === before || !rows.has(parent))
      throw new HttpError(409, incomplete);
    cursor = nextCursor(page.pagination);
    if (cursor && seen.has(cursor)) throw new HttpError(409, incomplete);
    if (cursor) seen.add(cursor);
  } while (cursor);
  if (!rows.has(ref.ts)) throw new HttpError(409, unverifiable);
  const opening = rows.get(parent)!.text;
  const transcript = [];
  for (const [ts, row] of rows) {
    if (!row.text) throw new HttpError(409, incomplete);
    transcript.push((row.author || "Slack") + " · " + ts + "\n" + row.text);
  }
  return { opening, body: transcript.join("\n\n") };
}

const helper = fileURLToPath(new URL("./piSlackMcp.mjs", import.meta.url));
const unavailable =
  "Pi's Slack MCP is unavailable. Check pi mcp list on the work host.";

export async function readSlackMessage(ref: SlackRef) {
  return linkedSlackMessage(ref, (await readPage(slackReadArgs(ref))).messages);
}

async function readPage(args: ReadArgs): Promise<Page> {
  // Keep Pi's OAuth state and the raw MCP response out of the command
  // journal. The worker receives only the channel and timestamp on stdin.
  const data = await new Promise<Partial<Page> & { error?: string }>(
    (resolve, reject) => {
      const child = execFile(
        process.execPath,
        [helper],
        {
          cwd: process.env.WORKGRAPHD_STATE_DIR,
          env: {
            HOME: process.env.HOME,
            PATH: process.env.PATH,
            PI_CODING_AGENT_DIR: piAgentDir(),
          },
          timeout: 15000,
          killSignal: "SIGKILL",
          maxBuffer: 8 * 1024 * 1024,
          encoding: "utf8",
        },
        (err, stdout) => {
          if (!err) {
            try {
              return resolve(JSON.parse(stdout));
            } catch {
              // Never surface raw Slack text or a provider error to the client.
            }
          }
          reject(new HttpError(503, unavailable));
        },
      );
      child.stdin!.on("error", () => {});
      child.stdin!.end(JSON.stringify(args));
    },
  );
  if (data?.error === "login")
    throw new HttpError(
      503,
      "Sign in on the host with pi mcp login slack, then retry.",
    );
  if (data?.error === "config")
    throw new HttpError(
      503,
      "Enable slack_read_thread in Pi's global slack MCP configuration.",
    );
  if (data?.error === "access")
    throw new HttpError(
      403,
      "Pi's Slack account could not read that message. Check channel access or copy a different link.",
    );
  if (typeof data?.messages !== "string") throw new HttpError(503, unavailable);
  return { messages: data.messages, pagination: data.pagination };
}
