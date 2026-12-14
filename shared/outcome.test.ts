import { describe, expect, it } from "vitest";
import {
  compactOutcome,
  issueOutcome,
  outcomeLabel,
  parseCompactOutcome,
  tallyLine,
  tallyOutcomes,
} from "./outcome.ts";

const closed = (outcome: string, status = "recorded") => ({
  status: "closed" as const,
  metadata: { workgraph_outcome: outcome, workgraph_outcome_status: status },
});

describe("compactOutcome / parseCompactOutcome", () => {
  it("round-trips each outcome", () => {
    for (const outcome of [
      { outcome: "clean" as const },
      { outcome: "needed_fixes" as const },
      { outcome: "needed_fixes" as const, fixRounds: 2 },
      { outcome: "abandoned" as const },
      { outcome: "unknown" as const },
    ]) {
      expect(parseCompactOutcome(compactOutcome(outcome))).toEqual(outcome);
    }
    expect(compactOutcome({ outcome: "needed_fixes", fixRounds: 2 })).toBe(
      "needed_fixes:2",
    );
  });

  // pi-workgraph clears a key by writing "".
  it("reads nothing from a cleared key or a word it does not know", () => {
    expect(parseCompactOutcome("")).toBeNull();
    expect(parseCompactOutcome(undefined)).toBeNull();
    expect(parseCompactOutcome("fine")).toBeNull();
    expect(parseCompactOutcome("clean:1")).toBeNull();
    expect(parseCompactOutcome("needed_fixes:two")).toBeNull();
    expect(parseCompactOutcome("needed_fixes:1:2")).toBeNull();
  });
});

describe("issueOutcome", () => {
  it("reads the outcome recorded for a closed issue", () => {
    expect(issueOutcome(closed("needed_fixes:3"))).toEqual({
      outcome: "needed_fixes",
      fixRounds: 3,
    });
  });

  // The metadata does not say which close it grades.
  it("shows nothing on an issue that runs again", () => {
    expect(
      issueOutcome({ ...closed("clean"), status: "in_progress" }),
    ).toBeNull();
  });

  it("shows nothing while a step is only expected to report", () => {
    expect(issueOutcome(closed("clean", "pending"))).toBeNull();
    expect(issueOutcome(closed("", ""))).toBeNull();
  });
});

describe("outcomeLabel", () => {
  it("says each outcome in a card's words", () => {
    expect(outcomeLabel({ outcome: "clean" })).toBe("Needed nothing");
    expect(outcomeLabel({ outcome: "needed_fixes" })).toBe("Needed fixes");
    expect(outcomeLabel({ outcome: "needed_fixes", fixRounds: 1 })).toBe(
      "Needed fixes · 1 round",
    );
    expect(outcomeLabel({ outcome: "needed_fixes", fixRounds: 2 })).toBe(
      "Needed fixes · 2 rounds",
    );
    expect(outcomeLabel({ outcome: "abandoned" })).toBe("Abandoned");
    expect(outcomeLabel({ outcome: "unknown" })).toBe("Outcome not known");
  });
});

describe("tallyOutcomes / tallyLine", () => {
  it("counts each outcome, and never counts silence as clean", () => {
    const tally = tallyOutcomes([
      closed("clean"),
      closed("clean"),
      closed("needed_fixes:2"),
      closed("abandoned"),
      closed("unknown"),
      { status: "closed", metadata: {} },
    ]);
    expect(tally).toEqual({
      graded: 4,
      clean: 2,
      neededFixes: 1,
      abandoned: 1,
      ungraded: 2,
    });
    expect(tallyLine(tally)).toBe(
      "2 of 4 needed nothing · 1 needed fixes · 1 abandoned · 2 not graded",
    );
  });

  it("leaves out what did not happen", () => {
    expect(tallyLine(tallyOutcomes([closed("clean")]))).toBe(
      "1 of 1 needed nothing",
    );
  });

  it("says nothing when no issue has an outcome", () => {
    expect(
      tallyLine(tallyOutcomes([{ status: "closed", metadata: {} }])),
    ).toBeNull();
    expect(tallyLine(tallyOutcomes([]))).toBeNull();
  });
});
