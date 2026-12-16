import { parsePullRequestUrl } from "../../shared/pullRequest.ts";
import { headFor, openPulls } from "../github.ts";
import { HttpError } from "../httpError.ts";
import { clean } from "./journal.ts";
import { pullLinks } from "./slackReview.ts";
import { reviewPlan } from "./taskPlan.ts";
import type { View } from "./view.ts";

export const maxReviews = 20;
export interface ReviewItem {
  url: string;
  headSha: string;
  title: string;
  after?: string;
  subscription?: string;
  workspaceVersion?: string;
}
export type ReviewBatch = {
  kind: "review-batch";
  description: string;
  items: ReviewItem[];
};

const statedHead =
  /^([a-f\d]{7,64}) is (?:the )?(?:last|latest|current) (?:commit|head)[,.]?\s+/i;
const requestedHead =
  /^(?:re[- ]?review|review again) (?:commit )?([a-f\d]{7,64})$/i;

// A referenced SHA constrains the request. Never silently switch to a
// different commit when a new push races the user's follow-up.
export async function latestReviewHead(cwd: string, url: string, text = "") {
  const { prefix } = reviewCommand(text);
  const head = await headFor(cwd, url);
  if (prefix && !head.toLowerCase().startsWith(prefix.toLowerCase()))
    throw new HttpError(
      409,
      "The requested commit is no longer the PR head. Refresh before reviewing.",
    );
  return head;
}

// Only a whole instruction asks for a new revision. "Why did you re-review?"
// and questions about earlier findings stay bound to the reviewed revision.
function reviewCommand(text: string) {
  const value = text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^ok(?:ay)?[,.!]? /i, "");
  const prefix = statedHead.exec(value)?.[1];
  const command = value
    .replace(statedHead, "")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/i, "")
    .replace(/(?:,? please)?[.!?]*$/i, "");
  const direct = !prefix && requestedHead.exec(command);
  return direct
    ? { command: "re-review", prefix: direct[1] }
    : { command, prefix };
}

export function latestReviewIntent(text = "") {
  const { command } = reviewCommand(text);
  return /^(?:re[- ]?review(?: (?:it|this|this pr|the pr|(?:the )?(?:latest|new) (?:commit|changes?)))?|review (?:it |this |this pr |the pr )?again|review (?:the )?(?:latest|new)(?: (?:changes?|commit|revision|head))?)(?: now)?$/i.test(
    command,
  );
}

// Treat one explicit review request as a unit. Listing several links in a
// comparison, a follow-up, or a work request must not launch paid reviewers.
export function batchLinks(text: string) {
  const value = text.trim();
  const links = pullLinks(value);
  if (links.length < 2) return [];
  if (
    !/^(?:please\s+)?(?:re-?)?review\b/i.test(value) &&
    !/^https:\/\/github\.com\//i.test(value)
  )
    return [];
  // A single requested review may mention its parent or another PR for context.
  if (
    /^(?:please\s+)?(?:re-?)?review\s+(?:one|this|a|the following)\s+(?:open\s+)?(?:pr|pull request)\b/i.test(
      value,
    )
  )
    return [];
  // A plain URL list is OK. A request to compare one PR to another is not a batch.
  const words = value.replace(/https:\/\/github\.com\/[^\s]+/gi, "").trim();
  if (/^https:/i.test(value) && !/^[(,;\s)\-]*$/.test(words)) return [];
  if (
    /\b(?:against|compared (?:to|with)|versus|vs\.?|in the context of|for (?:context|reference))\s+(?:<|[(])?https:\/\/github\.com\//i.test(
      value,
    )
  )
    return [];
  if (links.length > maxReviews)
    throw new HttpError(
      400,
      "Review up to " + maxReviews + " PRs at once. Nothing queued.",
    );
  return links;
}

// Strip the other targets and their list entries. The user may still have
// shared criteria before and after the list, including a requested order.
export function instructionsFor(description: string, target: string) {
  return description
    .split("\n")
    .flatMap((line) => {
      const urls = pullLinks(line);
      if (!urls.length) return [line];
      if (!urls.some((u) => u.toLowerCase() === target.toLowerCase()))
        return [];
      return [
        line
          .replace(
            /https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*\S*/gi,
            (link) => {
              const url = pullLinks(link)[0];
              return url?.toLowerCase() === target.toLowerCase() ? url : "";
            },
          )
          .trimEnd(),
      ];
    })
    .join("\n")
    .trim();
}

interface Pull {
  url: string;
  headSha: string;
  headRepository: string;
  headBranch: string;
  description?: { base: string; title: string; baseSha: string };
}

// A base branch names a parent only within that same repository. Do not
// infer dependencies from shared default branches or untrusted PR bodies.
export function dependencies(pulls: Pull[], sequential = false) {
  const parents = pulls.map((p, n) => {
    const repo = parsePullRequestUrl(p.url)!.repository;
    const base = p.description?.base;
    const matches = base
      ? pulls.filter(
          (other) =>
            other.url !== p.url &&
            other.headRepository.toLowerCase() === repo.toLowerCase() &&
            other.headBranch === base,
        )
      : [];
    if (matches.length > 1)
      throw new HttpError(
        409,
        "More than one PR in the batch matches a base branch.",
      );
    if (sequential && matches[0] && pulls.indexOf(matches[0]) >= n)
      throw new HttpError(
        409,
        "Put the stacked PR after its parent before starting a sequential batch.",
      );
    return sequential ? pulls[n - 1]?.url : matches[0]?.url;
  });
  const byUrl = new Map(pulls.map((p, n) => [p.url, parents[n]]));
  for (const p of pulls) {
    const seen = new Set<string>();
    for (let url: string | undefined = p.url; url; url = byUrl.get(url)) {
      if (seen.has(url))
        throw new HttpError(
          409,
          "Circular PR dependencies. Check the base branches.",
        );
      seen.add(url);
    }
  }
  return parents;
}

export async function planReviews(
  v: View,
  description: string,
): Promise<ReviewBatch> {
  const urls = batchLinks(description);
  if (urls.length < 2)
    throw new HttpError(400, "Supply two or more distinct GitHub PR links.");
  const pulls: Pull[] = [];
  let cursor = 0;
  const read = async () => {
    while (cursor < urls.length) {
      const pos = cursor++,
        url = urls[pos]!;
      const ref = parsePullRequestUrl(url)!;
      const found = await openPulls(
        process.env.WORKGRAPHD_STATE_DIR!,
        ref.repository,
        ref.url,
        undefined,
        true,
      ).catch(() => []);
      if (found.length !== 1)
        throw new HttpError(
          409,
          "Cannot verify one open PR at " + url + ". Nothing queued.",
        );
      pulls[pos] = found[0]!;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, read));
  const parents = dependencies(
    pulls,
    /\b(?:sequentially|serially|one at a time)\b/i.test(description),
  );
  const items = pulls.map((pr, n) => {
    const repo = parsePullRequestUrl(pr.url)!.repository.toLowerCase();
    const matches = [...v.repos].filter(
      ([, name]) => name.toLowerCase() === repo,
    );
    if (matches.length > 1)
      throw new HttpError(
        409,
        "Several subscriptions match " + repo + ". Nothing queued.",
      );
    const subscription = matches[0]?.[0];
    const plan = reviewPlan(v.registry, pr.url, subscription);
    return {
      url: pr.url,
      headSha: pr.headSha,
      title: clean(pr.description?.title || "", 180)
        .replace(/\s+/g, " ")
        .trim(),
      ...(parents[n] ? { after: parents[n] } : {}),
      ...(subscription ? { subscription } : {}),
      ...(plan.paths.length ? { workspaceVersion: plan.workspaceVersion } : {}),
    };
  });
  return { kind: "review-batch", description, items };
}

export function batchChoice(action: ReviewBatch) {
  const n = action.items.length,
    count = action.items.filter((i) => !!i.after).length;
  return {
    label: "Review " + n + " pull requests privately",
    location:
      count +
      " " +
      (count === 1 ? "dependency" : "dependencies") +
      " · paced by CPU and memory · no GitHub posts",
    action,
  };
}
