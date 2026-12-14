import { describe, expect, it } from "vitest";
import { currentPhaseName } from "./phaseNames.ts";
import { stageLabel } from "./progress.ts";

describe("a phase that changed its name", () => {
  it("is called by its current name", () => {
    expect(currentPhaseName("judging")).toBe("reviewing");
  });

  it("leaves every other name, and any other text, as it is", () => {
    for (const name of ["reviewing", "verifying", "accepted", "", "judged"]) {
      expect(currentPhaseName(name)).toBe(name);
    }
  });

  it("gets the current label wherever a phase is shown", () => {
    expect(stageLabel("judging")).toBe("Reviewing");
    expect(stageLabel("reviewing")).toBe("Reviewing");
  });
});
