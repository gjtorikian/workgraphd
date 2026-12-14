/**
 * Slack adapter: turn a pasted message permalink into ONE importable item.
 *
 * A thread is one unit of work, never one per message. Slack conversations are
 * how a piece of work gets described, not a list of tasks — fanning a 40-reply
 * thread out into 40 drafts would be indistinguishable from a bug. So this
 * module always returns exactly one item, with the thread's text as its body.
 *
 * Unlike Linear, a missing credential is a DEGRADATION here rather than an
 * error: the permalink alone identifies the work, so a token-less import still
 * produces a usable draft that links back to the conversation. That is why
 * `fetchSlackItems` takes `string | null` and never calls the API for null.
 *
 * ---------------------------------------------------------------------------
 * API NOTES — https://slack.com/api
 *
 * Permalinks       `/archives/<CHANNEL>/p<digits>`, where the digits are the
 *                  message ts with its dot removed. Recovering the ts means
 *                  putting the dot back before the last SIX digits — Slack's
 *                  microsecond suffix is fixed-width, the seconds part is not.
 * ?thread_ts=      Present when the link points at a REPLY. It is the parent's
 *                  ts, and it is the one `conversations.replies` wants; passing
 *                  the reply's own ts returns just that message.
 * ok:false         A Slack failure is HTTP 200 with `{ok:false, error:"..."}`,
 *                  so the status code alone proves nothing.
 * ---------------------------------------------------------------------------
 */
import type { SourceItem } from "./imports.ts";
import { HttpError } from "./workgraph.ts";

export interface SlackRef {
  /** Channel id as it appears in the permalink, e.g. "C0123ABCD". */
  channel: string;
  /** Message ts recovered from the p-number, e.g. "1712345678.901234". */
  ts: string;
  /** Parent ts from `?thread_ts=`; null when the link is not a reply. */
  threadTs: string | null;
  /** The permalink exactly as pasted — what the draft links back to. */
  url: string;
}

/** Channel/DM ids: a letter, then alphanumerics. Uppercase, always. */
const CHANNEL_ID = /^[A-Z][A-Z0-9]+$/;

/** `p` + the ts digits. Seven is the shortest plausible epoch-second prefix. */
const P_NUMBER = /^p(\d{7,})$/;

/** Slack timestamps are `<seconds>.<microseconds>`, both all-digit. */
const SLACK_TS = /^\d+\.\d+$/;

/** Slack's microsecond suffix, the fixed-width half of a ts. */
const TS_FRACTION_DIGITS = 6;

/** One page of replies. Long threads are summarized by the link, not copied. */
const REPLY_LIMIT = 50;

/** Card titles are one line; past this the thread's own text is the detail. */
const MAX_TITLE_CHARS = 80;

/**
 * Parse a Slack message permalink, or null when it is not one.
 *
 * Only the `/archives/<channel>/p<digits>` permalink form is accepted — it is
 * the one Slack's "Copy link" produces and the only one that names a specific
 * message. A channel link with no message, or a non-Slack host, is null.
 */
export function parseSlackUrl(url: string): SlackRef | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  // Endswith, not equals: the workspace subdomain is required. Bare slack.com
  // serves marketing pages, never permalinks.
  if (!parsed.hostname.toLowerCase().endsWith(".slack.com")) return null;

  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  const [archives, channel, message] = segments;
  if (archives !== "archives" || !channel || !message) return null;
  if (!CHANNEL_ID.test(channel)) return null;

  const digits = P_NUMBER.exec(message)?.[1];
  if (!digits) return null;

  return {
    channel,
    ts: insertTsDot(digits),
    threadTs: asTimestamp(parsed.searchParams.get("thread_ts")),
    url,
  };
}

/**
 * Why a Slack URL cannot be imported, or null when the URL is not Slack's at
 * all. Same contract as describeLinearUrl: only consulted after
 * `parseSlackUrl` has said no, so a non-null answer is always a dead end.
 */
export function describeSlackUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "slack.com" && !host.endsWith(".slack.com")) return null;

  const shapes = `use Slack's "Copy link" on a message`;
  if (parsed.protocol !== "https:") {
    return `Slack permalinks must be https — ${shapes}`;
  }
  // Bare slack.com serves marketing and the app itself; a permalink always
  // carries the workspace subdomain.
  if (host === "slack.com") {
    return `That link has no workspace subdomain — ${shapes}`;
  }

  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  const [archives, channel, message] = segments;
  if (archives !== "archives") {
    return `That is a Slack link, but not a message permalink — ${shapes}`;
  }
  if (!channel) {
    return `That permalink is missing its channel id — ${shapes}`;
  }
  if (!CHANNEL_ID.test(channel)) {
    return `"${channel}" is not a Slack channel id — ${shapes}`;
  }
  if (!message || !P_NUMBER.test(message)) {
    return `That is a channel link with no message in it — ${shapes}`;
  }
  return `That is a Slack link, but not a message permalink — ${shapes}`;
}

/** "1712345678901234" -> "1712345678.901234". */
function insertTsDot(digits: string): string {
  const split = digits.length - TS_FRACTION_DIGITS;
  return `${digits.slice(0, split)}.${digits.slice(split)}`;
}

/** The ts digits back out of a parsed ref, for the dedup ref and nothing else. */
function tsDigits(ts: string): string {
  return ts.replace(".", "");
}

/** A ts-shaped value, or null. A malformed `thread_ts` is treated as absent. */
function asTimestamp(value: string | null): string | null {
  return value && SLACK_TS.test(value) ? value : null;
}

/** GET a Slack Web API method. Injectable so tests never touch the network. */
export type SlackApi = (
  method: string,
  params: Record<string, string>,
  token: string,
) => Promise<unknown>;

const defaultApi: SlackApi = async (method, params, token) => {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`https://slack.com/api/${method}?${query}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new HttpError(502, `Slack API returned HTTP ${res.status}`);
  }
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new HttpError(502, "Slack API returned a non-JSON response");
  }
};

let api: SlackApi = defaultApi;

/** Swap the Slack transport (tests). Pass null to restore the default. */
export function setSlackApi(fn: SlackApi | null): void {
  api = fn ?? defaultApi;
}

/**
 * Resolve a permalink to the single item it represents.
 *
 * With a token the thread is read and becomes the draft's body; with `null` the
 * link is all we have and the item carries `body: null`, which the caller
 * reports as a degradation. Either way the ref is identical, so importing the
 * same link again after the token appears is still a dedup hit, not a second
 * card.
 */
export async function fetchSlackItems(
  ref: SlackRef,
  token: string | null,
): Promise<SourceItem[]> {
  const base: SourceItem = {
    source: "slack",
    ref: `slack:${ref.channel}/p${tsDigits(ref.ts)}`,
    url: ref.url,
    title: `Slack thread in ${ref.channel}`,
    body: null,
  };
  if (!token) return [base];

  const body = asRecord(
    await api(
      "conversations.replies",
      {
        channel: ref.channel,
        // The parent's ts when the link points at a reply, or the thread would
        // come back as the single message that was linked.
        ts: ref.threadTs ?? ref.ts,
        limit: String(REPLY_LIMIT),
      },
      token,
    ),
  );
  if (!body) throw new HttpError(502, "Slack API returned an unreadable body");
  if (body.ok !== true) {
    throw new HttpError(
      502,
      `Slack API: ${asString(body.error) ?? "unknown error"}`,
    );
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const transcript = messages
    .map((message) => renderMessage(message))
    .filter((line): line is string => line !== null);

  return [
    {
      ...base,
      title: titleFor(messages[0]) ?? base.title,
      body: transcript.length > 0 ? transcript.join("\n\n") : null,
    },
  ];
}

/** `<user>: <text>`, or null for a message with nothing to read. */
function renderMessage(message: unknown): string | null {
  const text = asString(asRecord(message)?.text);
  if (!text) return null;
  // Bot and app messages have no `user`; the transcript still wants the shape.
  const user = asString(asRecord(message)?.user) ?? "unknown";
  return `${user}: ${text}`;
}

/**
 * The thread's opener, first line only, as the card title. Slack messages are
 * paragraphs — a full one would be a title nobody can scan.
 */
function titleFor(message: unknown): string | null {
  const text = asString(asRecord(message)?.text);
  if (!text) return null;
  const line = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  return line.length > MAX_TITLE_CHARS
    ? `${line.slice(0, MAX_TITLE_CHARS)}…`
    : line;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** A string with something in it, or null — blank is as absent as missing. */
function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
