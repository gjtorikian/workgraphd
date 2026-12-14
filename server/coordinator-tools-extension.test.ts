import { describe, expect, it } from "vitest";
import extension, {
  COORDINATOR_SHELL_TIMEOUT_SECONDS,
  COORDINATOR_TOOL_GUIDANCE,
  NO_PERSON_REASON,
} from "./coordinator-tools-extension.ts";

function harness() {
  const hooks: Record<string, (event: any) => any> = {};
  extension({
    on(name, handler) {
      hooks[name] = handler;
    },
  });
  return hooks;
}

describe("coordinator tool guidance", () => {
  it("adds Node guidance on every agent start while preserving chained instructions", () => {
    const hooks = harness();
    for (const systemPrompt of ["Repository instructions", "Updated context"]) {
      expect(hooks.before_agent_start!({ systemPrompt })).toEqual({
        systemPrompt: `${systemPrompt}\n\n${COORDINATOR_TOOL_GUIDANCE}`,
      });
    }
  });

  it("bounds the previously unbounded helper call without rewriting its command", () => {
    const hooks = harness();
    const command = "node -e 'console.log(JSON.parse(process.argv[1]))' '{}'";
    const input: Record<string, unknown> = { command };
    hooks.tool_call!({ toolName: "bash", input });
    expect(input).toEqual({
      command,
      timeout: COORDINATOR_SHELL_TIMEOUT_SECONDS,
    });
  });

  it.each([5, 120, 600])(
    "preserves an explicit %i-second timeout",
    (timeout) => {
      const input = { command: "./gradlew test", timeout };
      harness().tool_call!({ toolName: "bash", input });
      expect(input.timeout).toBe(timeout);
    },
  );

  it("leaves other tool inputs alone", () => {
    const input = { path: ".oagen-manifest.json" };
    expect(harness().tool_call!({ toolName: "read", input })).toBeUndefined();
    expect(input).toEqual({ path: ".oagen-manifest.json" });
  });

  // A worker asked for a decision, the coordinator put it on the card, and
  // then the coordinator's own model asked the same thing with this tool.
  // Nothing answers that prompt, and the repo claimed no work while it waited.
  it("refuses a question to the user, and ends the turn", () => {
    const result = harness().tool_call!({
      toolName: "ask_user_question",
      input: { questions: [{ question: "Keep the comment?" }] },
    });
    expect(result).toEqual({
      block: true,
      reason: NO_PERSON_REASON,
      terminate: true,
    });
    expect(NO_PERSON_REASON).toMatch(/the user answers it on the board/);
    expect(NO_PERSON_REASON).toMatch(
      /do not answer a decision request for the user/,
    );
  });

  it("does not refuse a shell command", () => {
    expect(
      harness().tool_call!({ toolName: "bash", input: { command: "ls" } }),
    ).toBeUndefined();
  });
});
