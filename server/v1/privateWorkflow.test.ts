import { expect, it } from "vitest";
import { privateEscalation } from "./privateWorkflow.ts";

function escalation(workflowRunId: string, reason: string) {
  return {
    text:
      "workgraph-lease escalated " + JSON.stringify({ workflowRunId, reason }),
  };
}

it("explains failures on the unchanged code without copying check output", () => {
  const event = escalation(
    "here",
    "the check already fails on the base tree: exited 1 (private data)",
  );
  const reason = privateEscalation("here", [
    event,
    escalation("other", "review retries exhausted"),
  ]);
  expect(reason).toContain("both the edited and unchanged code");
  expect(reason).not.toContain("private data");
  expect(privateEscalation("next", [event])).toBeUndefined();
  expect(privateEscalation(undefined, [event])).toBeUndefined();
});

it("uses only the latest escalation on the current run", () => {
  const event = escalation(
    "here",
    "review retries exhausted (2): private details",
  );
  expect(privateEscalation("here", [event])).toMatch(
    /^Independent review ran out of retries/,
  );
  expect(
    privateEscalation("here", [event, escalation("here", "other reason")]),
  ).toBeUndefined();
  expect(
    privateEscalation("here", [{ text: "workgraph-lease escalated {" }]),
  ).toBeUndefined();
});
