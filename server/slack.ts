/** A Slack permalink names one message. For a reply, thread_ts names its
 * parent, and the path still names the exact reply to review or import. */
import type { SourceItem } from "./imports.ts";
import { readSlackThread } from "./slackMcp.ts";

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
const P_NUMBER = /^p([1-9]\d{6,19})$/;

/** Slack timestamps are `<seconds>.<microseconds>`, both all-digit. */
const SLACK_TS = /^[1-9]\d{0,13}\.\d{6}$/;

/** Slack's microsecond suffix, the fixed-width half of a ts. */
const TS_FRACTION_DIGITS = 6;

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
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    /\s/.test(url) ||
    !/^\/archives\/[^/]+\/[^/]+\/?$/.test(parsed.pathname)
  )
    return null;
  // Endswith, not equals: the workspace subdomain is required. Bare slack.com
  // serves marketing pages, never permalinks.
  if (!parsed.hostname.toLowerCase().endsWith(".slack.com")) return null;

  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  const [archives, channel, message] = segments;
  if (archives !== "archives" || !channel || !message) return null;
  if (!CHANNEL_ID.test(channel)) return null;

  const digits = P_NUMBER.exec(message)?.[1];
  if (!digits) return null;
  const params = parsed.searchParams;
  const threadTs = params.get("thread_ts");
  if (
    (threadTs !== null && !SLACK_TS.test(threadTs)) ||
    params.getAll("thread_ts").length > 1 ||
    params.getAll("cid").length > 1 ||
    (params.has("cid") && params.get("cid") !== channel)
  )
    return null;

  return {
    channel,
    ts: insertTsDot(digits),
    threadTs,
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

/** Every permalink in a conversation refers to the same project issue. */
export function slackThreadRef(ref: SlackRef): string {
  return (
    "slack:" + ref.channel + "/p" + (ref.threadTs ?? ref.ts).replace(".", "")
  );
}

/** Explicit imports copy the thread into one project issue. Private reviews
 * have a separate path that only extracts a PR from the selected post. */
export async function fetchSlackItems(
  ref: SlackRef,
  read = readSlackThread,
): Promise<SourceItem[]> {
  const { opening, body } = await read(ref);
  const line = opening.split(/\r?\n/, 1)[0]!.trim();
  const title =
    line.length > MAX_TITLE_CHARS ? line.slice(0, MAX_TITLE_CHARS) + "…" : line;
  return [
    {
      source: "slack",
      ref: slackThreadRef(ref),
      url: ref.url,
      title,
      body,
    },
  ];
}
