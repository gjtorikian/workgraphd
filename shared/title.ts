/**
 * A title for an issue whose author wrote only a description.
 *
 * Someone who skips the title has usually put the whole ask in one line, so
 * the first line that says something is the title. Nothing is summarized and
 * no model is asked: the title is there the moment the card is, it is the
 * author's own words, and the dialog can show it before the issue exists.
 * The description is left whole, so a title that was cut loses nothing.
 */

/** Past this a card's title stops being something to scan. */
export const MAX_TITLE_CHARS = 80;

/** A sentence shorter than this is not a title: "Hi." or "Bug." */
const MIN_SENTENCE_CHARS = 15;

const IMAGE_ONLY = /^!\[[^\]]*\]\([^)]*\)$/;
const LINK_ONLY = /^<?https?:\/\/\S+>?$/i;
/** "Dropped from GitHub: https://…": a label and a link, and nothing said. */
const LABELED_LINK = /^[^:]{0,40}:\s*<?https?:\/\/\S+>?$/i;
/** Heading, quote, list, numbered-list and task-box markers at a line's start. */
const MARKERS = /^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/;

/** One line of a description as a title would say it, or "" when the line
 * points at something (an image, a link) instead of saying something. */
function said(line: string): string {
  const text = line.replace(MARKERS, "").replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  if (IMAGE_ONLY.test(text) || LINK_ONLY.test(text) || LABELED_LINK.test(text))
    return "";
  return text;
}

/** Where the first sentence ends, when it ends inside the limit. A period
 * counts only before a capital, so "e.g. nested" and "v1.2 is" do not. */
function firstSentence(text: string): string | null {
  const end = /[.?!](?=\s+\p{Lu})/gu;
  for (let hit = end.exec(text); hit; hit = end.exec(text)) {
    const length = hit.index + 1;
    if (length > MAX_TITLE_CHARS) return null;
    if (length >= MIN_SENTENCE_CHARS) return text.slice(0, length);
  }
  return null;
}

function clip(text: string): string {
  if (text.length <= MAX_TITLE_CHARS) return text;
  const sentence = firstSentence(text);
  if (sentence) return sentence;
  const room = text.slice(0, MAX_TITLE_CHARS - 1);
  const space = room.lastIndexOf(" ");
  const cut = space >= MIN_SENTENCE_CHARS ? room.slice(0, space) : room;
  return `${cut.replace(/[\s,;:.-]+$/, "")}…`;
}

/** A plain lowercase first word starts with a capital, as a typed title
 * would. Anything else ("iOS", "workos-node", "`npm ci`") is left as written. */
function capitalize(text: string): string {
  return /^[a-z]+(?:'[a-z]+)?(?=\s|$)/.test(text)
    ? text[0]!.toUpperCase() + text.slice(1)
    : text;
}

/**
 * The title a description implies, or null when it says nothing a title
 * could be made of (it is empty, or holds only screenshots and links).
 */
export function titleFromDescription(description: string): string | null {
  for (const line of description.split(/\r?\n/)) {
    const text = said(line);
    if (!text) continue;
    // "Fix the thing." is titled "Fix the thing"; "Does it fail?" keeps its mark.
    const clipped = clip(text);
    const title =
      clipped.endsWith(".") && !clipped.endsWith("..")
        ? clipped.slice(0, -1)
        : clipped;
    return capitalize(title);
  }
  return null;
}

/**
 * The title an issue is created with: what was typed, else what the
 * description implies. Null means there is nothing to name the issue by.
 */
export function issueTitle(
  title: unknown,
  description: unknown,
): string | null {
  const typed = typeof title === "string" ? title.trim() : "";
  if (typed) return typed;
  return typeof description === "string"
    ? titleFromDescription(description)
    : null;
}
