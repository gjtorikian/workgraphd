import { describe, expect, it } from "vitest";
import { issueTitle, MAX_TITLE_CHARS, titleFromDescription } from "./title.ts";

describe("a title taken from the description", () => {
  it("is the one line someone wrote instead of a title", () => {
    expect(
      titleFromDescription(
        "babysit workos/oagen#804 until it's greptile 5/5 and green",
      ),
    ).toBe("Babysit workos/oagen#804 until it's greptile 5/5 and green");
  });

  it("is the first line that says something", () => {
    expect(
      titleFromDescription(
        [
          "",
          "![screenshot](.workgraph/attachments/a.png)",
          "https://github.com/acme/app/pull/7",
          "Dropped from GitHub: https://github.com/acme/app/pull/7",
          "---",
          "the login page loops after a password reset",
          "It started on Tuesday.",
        ].join("\n"),
      ),
    ).toBe("The login page loops after a password reset");
  });

  it("is nothing when the description only points at things", () => {
    for (const description of [
      "",
      "  \n\n ",
      "![a](b.png)\n\n![c](d.png)\n",
      "Dropped from Slack: https://acme.slack.com/archives/C1/p1",
      "```\n```",
    ])
      expect(titleFromDescription(description)).toBeNull();
  });

  it("drops the markdown a line starts with, and a closing period", () => {
    expect(titleFromDescription("## Retry the upload once.")).toBe(
      "Retry the upload once",
    );
    expect(titleFromDescription("- [ ] rename   the  flag")).toBe(
      "Rename the flag",
    );
    expect(titleFromDescription("> 1. why does CI skip the lint job?")).toBe(
      "Why does CI skip the lint job?",
    );
    expect(titleFromDescription("Wait for the deploy...")).toBe(
      "Wait for the deploy...",
    );
  });

  it("leaves a first word that is a name as it was written", () => {
    for (const line of [
      "iOS build fails on Xcode 16",
      "workos-node drops the retry header",
      "`npm ci` fails on a clean checkout",
      "#804 needs a rebase",
    ])
      expect(titleFromDescription(line)).toBe(line);
  });

  it("uses the first sentence of a long line", () => {
    const line =
      "The guard fails open on binary diffs. An attacker can rewrite a generated file by putting one NUL byte in it.";
    expect(titleFromDescription(line)).toBe(
      "The guard fails open on binary diffs",
    );
  });

  it("does not take an abbreviation or a version for a sentence end", () => {
    const title = titleFromDescription(
      "Handle odd refs in the parser, e.g. nested ones, and v1.2 is the release that has to carry the fix for it",
    );
    expect(title).toBe(
      "Handle odd refs in the parser, e.g. nested ones, and v1.2 is the release that…",
    );
  });

  it("cuts a long line with no sentence at a word, inside the limit", () => {
    const title = titleFromDescription(
      "make the importer accept a link with no repo chosen and work out the repo from what the issue says about itself",
    )!;
    expect(title).toBe(
      "Make the importer accept a link with no repo chosen and work out the repo from…",
    );
    expect(title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
    // One unbroken run has no word to cut at.
    const run = titleFromDescription("x".repeat(200))!;
    expect(run).toBe(`${"x".repeat(MAX_TITLE_CHARS - 1)}…`);
  });
});

describe("the title an issue is created with", () => {
  it("is what was typed, trimmed", () => {
    expect(issueTitle("  Fix the loop  ", "something else entirely")).toBe(
      "Fix the loop",
    );
  });

  it("comes from the description when the title is blank or missing", () => {
    expect(issueTitle("   ", "fix the loop")).toBe("Fix the loop");
    expect(issueTitle(undefined, "fix the loop")).toBe("Fix the loop");
    expect(issueTitle(7, "fix the loop")).toBe("Fix the loop");
  });

  it("is nothing when neither says anything", () => {
    expect(issueTitle("", "")).toBeNull();
    expect(issueTitle(undefined, undefined)).toBeNull();
    expect(issueTitle("", "![a](b.png)")).toBeNull();
    expect(issueTitle("", { text: "fix" })).toBeNull();
  });
});
