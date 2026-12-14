/**
 * Text as Markdown that shows each character as it is. Activity renders the
 * details of the trail as Markdown, and a command or a log is not Markdown:
 * `pytest tests/*_test.py` must keep its asterisk.
 */

/** The longest run of backticks in the text. */
function longestBackticks(text: string): number {
  return Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
}

/** Text as an inline code span. */
export function codeSpan(text: string): string {
  const fence = "`".repeat(longestBackticks(text) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Text as a fenced code block. */
export function codeBlock(text: string): string {
  const fence = "`".repeat(Math.max(3, longestBackticks(text) + 1));
  return `${fence}text\n${text}\n${fence}`;
}
