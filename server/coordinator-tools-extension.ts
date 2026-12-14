/** Tool guidance for coordinators launched by the dashboard. */
export const COORDINATOR_SHELL_TIMEOUT_SECONDS = 60;

export const COORDINATOR_TOOL_GUIDANCE = `For ad hoc JSON, JSONL, manifest, transcript, and text processing, use Node.js and its built-in fs/JSON APIs. Use the read tool when no processing is needed. Do not use Python, python3, pyenv, or mise for these helper operations.
For example, read a JSON manifest with:
node --input-type=module -e 'import fs from "node:fs"; const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(data);' .oagen-manifest.json
Pass filenames as arguments rather than interpolating them into JavaScript. Request Node.js for helper scripts when delegating this work, too. Continue to use the repository's own build and test commands.
Shell commands default to a 60-second timeout. Set an explicit finite timeout for commands that legitimately need longer. If a helper command times out, inspect the failure and change the approach instead of repeating it unchanged.`;

/** Pi's tool that asks the person at a session a question, and waits. */
export const QUESTION_TOOL = "ask_user_question";

/**
 * What a coordinator's model is told when it asks the user a question.
 *
 * No person is at a session that the dashboard starts, and the dashboard has
 * no control that answers a prompt of that session. A question there waited
 * without end, and pi-workgraph claimed no work in the repo until someone
 * stopped the coordinator. The usual cause is a worker that asks its
 * supervisor for a decision. pi-workgraph puts that question on the issue as
 * a decision request, and the board has a reply box for it, so the model's
 * own copy of the question adds nothing.
 */
export const NO_PERSON_REASON =
  "No person is at this session, and nothing can answer this prompt. When a worker asks for a decision, the coordinator records the question on the issue as a decision request, and the user answers it on the board. Do not ask again, do not answer a decision request for the user, and do not approve the issue again. End your turn.";

// Structural types follow Pi's extension API without adding an SDK dependency.
interface Pi {
  on(
    name: "before_agent_start",
    handler: (event: { systemPrompt: string }) => { systemPrompt: string },
  ): void;
  on(
    name: "tool_call",
    handler: (event: {
      toolName: string;
      input: Record<string, unknown>;
    }) => { block: true; reason: string; terminate: boolean } | void,
  ): void;
}

export default function coordinatorToolsExtension(pi: Pi): void {
  pi.on("before_agent_start", (event) => ({
    systemPrompt: `${event.systemPrompt}\n\n${COORDINATOR_TOOL_GUIDANCE}`,
  }));

  pi.on("tool_call", (event) => {
    // `terminate` ends the turn with the refusal, so the model does not go
    // on to answer the question itself.
    if (event.toolName === QUESTION_TOOL)
      return { block: true, reason: NO_PERSON_REASON, terminate: true };
    if (event.toolName !== "bash") return;
    // Pi applies input mutations to the actual call. An omitted timeout
    // otherwise means a stuck helper can block all new claims indefinitely.
    if (event.input.timeout === undefined) {
      event.input.timeout = COORDINATOR_SHELL_TIMEOUT_SECONDS;
    }
  });
}
