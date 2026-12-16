import { it, expect } from "vitest";
import {
  latestReviewIntent,
  batchLinks,
  dependencies,
  instructionsFor,
} from "./reviewBatch.ts";

const url = (n: number) => "https://github.com/example/demo/pull/" + n;
const pr = (
  n: number,
  headBranch: string,
  base = "main",
  headRepository = "example/demo",
) => ({
  url: url(n),
  headSha: "a".repeat(40),
  headRepository,
  headBranch,
  description: { base, title: "example", baseSha: "b".repeat(40) },
});

it("recognizes explicit new reviews, keeping all other questions on prior findings", () => {
  for (const text of [
    "review again",
    "ok review again",
    "OK, please review this PR again!",
    "Okay. Can you review again?",
    "ok re-review commit 1234abc",
    "Please re-review now.",
    "Can you review again?",
    "could you re-review it?",
    "review the latest commit",
    "review this PR again",
    "re-review new commit",
    "please review again!",
    "0123456 is the last commit, please re-review",
    "please re-review commit 1234abc",
  ])
    expect(latestReviewIntent(text), text).toBe(true);
  for (const text of [
    "why did you review again?",
    "okay, why did you review again?",
    "ok do not review again",
    "ok review again and push",
    "okay review again if I ask",
    "ok review again commit 1234abc and merge",
    "what about the latest commit?",
    "do not re-review",
    "0123456 is the last commit, do not re-review",
    "please re-review 0123456 if approved",
    "0123456 is the last commit, please re-review 1234567",
    "should I review again?",
    "review again and publish",
    "Review these findings",
    "",
  ])
    expect(latestReviewIntent(text), text).toBe(false);
});
it("deduplicates targets and keeps shared criteria isolated from a sibling entry", () => {
  const request =
    "Review two open pull requests\n1. " +
    url(7) +
    " - billing\n2. " +
    url(8) +
    " - logs\nCheck regressions.";
  expect(batchLinks(request)).toEqual([url(7), url(8)]);
  expect(batchLinks(url(7) + "\n" + url(8) + "\n" + url(7))).toEqual([
    url(7),
    url(8),
  ]);
  expect(instructionsFor(request, url(7))).toContain("Check regressions.");
  expect(instructionsFor(request, url(7))).not.toMatch(/logs|pull\/8/);
  expect(
    instructionsFor("review " + url(71) + " " + url(7), url(7)),
  ).not.toContain(url(71));
  for (const prefix of [
    "implement",
    "review one open pull request",
    "review this PR",
    "Compare",
  ])
    expect(batchLinks(prefix + " " + url(1) + " and " + url(2))).toEqual([]);
  expect(batchLinks("review " + url(1) + " against " + url(2))).toEqual([]);
  expect(() =>
    batchLinks(
      "Review " + Array.from({ length: 21 }, (_, i) => url(i + 1)).join(" "),
    ),
  ).toThrow("20");
});
it("infers only unambiguous, same-repository dependencies and rejects cycles", () => {
  const parent = pr(1, "topic"),
    child = pr(2, "next", "topic"),
    other = pr(3, "feature");
  expect(dependencies([child, parent, other])).toEqual([
    url(1),
    undefined,
    undefined,
  ]);
  expect(
    dependencies([child, { ...parent, headRepository: "fork/demo" }]),
  ).toEqual([undefined, undefined]);
  expect(dependencies([parent, child, other], true)).toEqual([
    undefined,
    url(1),
    url(2),
  ]);
  expect(() => dependencies([child, parent], true)).toThrow("parent");
  expect(() => dependencies([parent, child, pr(4, "topic")])).toThrow(
    "More than one",
  );
  expect(() => dependencies([child, pr(1, "topic", "next")])).toThrow(
    "Circular",
  );
});
