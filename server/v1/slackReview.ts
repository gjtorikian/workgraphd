import { parsePullRequestUrl } from "../../shared/pullRequest.ts";
import { HttpError } from "../httpError.ts";
import { parseSlackUrl, type SlackRef } from "../slack.ts";
import { readSlackMessage } from "../slackMcp.ts";

const copyLink =
  "Use Copy link on one Slack message, or paste its GitHub PR URL.";

// A single pasted link is an explicit lookup. Never search Slack for a
// free-form task, follow links in a PR, or infer a workspace on lookup errors.
export function slackReviewRequest(text: string) {
  const value = text.trim().replace(/^review(?:\s+this)?(?:\s+pr)?\s+/i, "");
  if (!/^https?:\/\/(?:[^\s/]*\.)?slack\.com(?:[/:?#]|$)/i.test(value))
    return null;
  const ref = parseSlackUrl(value);
  if (!ref) throw new HttpError(400, copyLink);
  return ref;
}

export function slackPull(message: string) {
  // In <url|display text> the label can name a different PR. Never treat
  // a link label, query string, or an adjacent message as another target.
  const text = message.replace(/<([^>|\n]+)\|[^>\n]*>/g, "<$1>");
  const links = new Map<string, string>();
  for (const match of text.matchAll(
    /(?:^|[\s(<\[])(https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*)(?=$|[\s/>?#)\],!;:]|\.(?:\s|$))/gi,
  )) {
    const pr = parsePullRequestUrl(match[1]!);
    if (pr) links.set(pr.url.toLowerCase(), pr.url);
  }
  if (links.size !== 1)
    throw new HttpError(
      409,
      links.size
        ? "Multiple PRs in this Slack message. Paste the GitHub PR URL you want."
        : "No GitHub PR in this Slack message. Paste a PR URL or link the exact reply.",
    );
  return [...links.values()][0]!;
}

export async function resolveSlackReview(ref: SlackRef) {
  return slackPull(await readSlackMessage(ref));
}
