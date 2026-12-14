import { describe, expect, it } from "vitest";
import {
  cleanSkills,
  deliverInstructions,
  MAX_STEP_SKILLS,
  prFollowUpMessage,
  prReviewInstructions,
  ROLE_STEPS,
  skillsSentence,
  STEPS,
} from "./steps.ts";

describe("cleanSkills", () => {
  it("trims, drops blanks, and keeps the first of a repeat", () => {
    expect(cleanSkills([" commit ", "", "pr", "commit", "  "])).toEqual([
      "commit",
      "pr",
    ]);
  });

  it("drops what is not a name instead of refusing the list", () => {
    expect(
      cleanSkills(["pr", 7, null, { name: "x" }, "x".repeat(101)]),
    ).toEqual(["pr"]);
    expect(cleanSkills("commit, pr")).toEqual([]);
    expect(cleanSkills(undefined)).toEqual([]);
  });

  it("stops at the cap", () => {
    const many = Array.from({ length: 50 }, (_, i) => `skill-${i}`);
    expect(cleanSkills(many)).toHaveLength(MAX_STEP_SKILLS);
  });
});

describe("skillsSentence", () => {
  it("says nothing when a step names no skill", () => {
    expect(skillsSentence([])).toBe("");
  });

  it("names one skill, or lists several", () => {
    expect(skillsSentence(["babysit"])).toBe("Use the babysit skill.");
    expect(skillsSentence(["commit", "pr"])).toBe(
      "Use these skills: commit, pr.",
    );
  });
});

describe("the steps", () => {
  it("lists the workflow's phases in order, then the board's own", () => {
    expect(STEPS.map((step) => step.id)).toEqual([
      "plan",
      "implement",
      "review",
      "revise",
      "deliver",
      "prReview",
    ]);
  });

  it("ties each workflow phase to the role that does it", () => {
    expect(ROLE_STEPS.map((step) => [step.id, step.role])).toEqual([
      ["plan", "planner"],
      ["implement", "implementer"],
      ["review", "reviewer"],
      ["revise", "revision"],
      ["deliver", "finalizer"],
    ]);
  });

  // pi-workgraph writes the instructions of the phases it runs, so there is
  // nothing for this board to add to them.
  it("offers extra instructions only where the board writes the text", () => {
    expect(STEPS.filter((step) => step.extra).map((step) => step.id)).toEqual([
      "deliver",
      "prReview",
    ]);
  });
});

describe("deliverInstructions", () => {
  it("names the chosen skills and ends with the extra rule", () => {
    const text = deliverInstructions({
      skills: ["commit", "pr"],
      extra: "  Wait for the bot's score.  ",
    });
    expect(text.split("\n")[1]).toBe("Use these skills: commit, pr.");
    expect(text.endsWith("Wait for the bot's score.")).toBe(true);
  });

  it("is a whole brief with no skills and nothing extra", () => {
    const text = deliverInstructions({ skills: [], extra: "" });
    expect(text).toMatch(/^Deliver the verified implementation/);
    expect(text).not.toMatch(/\n\n|\n$/);
  });

  // A run merges only when the person who asked said so. The brief has to
  // hold that line by itself, because the same text is sent whether or not
  // the issue asks for a merge.
  it("allows a merge or a comment only when the issue's request asks for one", () => {
    const text = deliverInstructions({ skills: [], extra: "" });
    expect(text).toMatch(
      /Do not approve or merge the pull request and do not comment on it, unless the issue's current request asks for that/,
    );
    expect(text).toMatch(/do it last, after the required checks pass/);
    expect(text).toMatch(/never open a second one for the same work/);
  });

  // A request that changes no code ("approve and merge") reaches this step
  // with an empty worktree, and its implementer did the merge already.
  it("has nothing to commit for a run that changed no file", () => {
    const text = deliverInstructions({ skills: [], extra: "" });
    expect(text).toMatch(
      /When the run changed no file and the issue names a pull request, there is nothing to commit or push/,
    );
    expect(text).toMatch(/report the pull request that the issue names/);
    expect(text).toMatch(/do not do that again/);
  });

  // The board reads the pull request link back from this result, so the
  // brief has to ask for it whatever else changes.
  it("asks for the result the board reads the pull request from", () => {
    expect(deliverInstructions({ skills: [], extra: "" })).toMatch(/prUrl/);
  });
});

describe("prReviewInstructions", () => {
  const pr = "https://github.com/o/r/pull/7";

  it("leads with the skill and names the pull request", () => {
    const text = prReviewInstructions({ skills: ["review"], extra: "" }, pr);
    expect(text.split("\n")[0]).toBe("Use the review skill.");
    expect(text).toContain(`Review ${pr} for correctness`);
  });

  it("adds the extra rule last", () => {
    const text = prReviewInstructions(
      { skills: [], extra: "Flag any new dependency." },
      pr,
    );
    expect(text.endsWith("Flag any new dependency.")).toBe(true);
  });
});

describe("prFollowUpMessage", () => {
  it("names the pull request and forbids a second one", () => {
    const text = prFollowUpMessage("https://github.com/o/r/pull/7");
    expect(text).toContain("https://github.com/o/r/pull/7");
    expect(text).toMatch(/Do not create another pull request/);
  });
});

// The point of the table: which skill does a phase is the human's choice.
// Text that named one would put that choice back in the code.
describe("the text the board writes", () => {
  const written = [
    deliverInstructions({ skills: [], extra: "" }),
    prReviewInstructions({ skills: [], extra: "" }, "https://example.test/1"),
    prFollowUpMessage("https://example.test/1"),
  ].join("\n");

  it("names no skill and no reviewer", () => {
    expect(written).not.toMatch(/github:|greptile|babysit/i);
    expect(written).not.toMatch(/Use the \S+ skill\b|Use these skills:/);
  });
});
