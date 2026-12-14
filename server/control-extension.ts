/** Native RPC slash command: runs immediately even while a model is busy.
 * Only the server sends it, after persisting the human's halt and fence. */
import { randomUUID } from "node:crypto";
import {
  CONTROL_STATUS_KEY,
  HALT_COMMAND,
  ISSUE_HALT_EVENT,
  type HaltCommand,
} from "../shared/control.ts";
interface Context {
  ui: { setStatus(key: string, value: string): void };
}
interface Pi {
  events: {
    on(name: string, handler: (value: unknown) => void): () => void;
    emit(name: string, value: unknown): void;
  };
  on(
    name: "session_start",
    handler: (event: unknown, ctx: Context) => void,
  ): void;
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: Context): Promise<void>;
    },
  ): void;
}
export const CANCEL_TIMEOUT_MS = 10_000;
export default function controlExtension(pi: Pi): void {
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setStatus(CONTROL_STATUS_KEY, JSON.stringify({ connected: true }));
  });
  pi.registerCommand(HALT_COMMAND, {
    description: "Halt one issue after an explicit dashboard request",
    async handler(args, ctx) {
      let request: HaltCommand;
      try {
        request = JSON.parse(Buffer.from(args, "base64url").toString("utf8"));
        if (
          typeof request.requestId !== "string" ||
          typeof request.issueId !== "string" ||
          !request.issueId ||
          !Number.isSafeInteger(request.leaseEpoch) ||
          request.leaseEpoch < 1 ||
          (request.workflowRunId !== undefined &&
            typeof request.workflowRunId !== "string")
        )
          return;
      } catch {
        return;
      }
      const notice = {
        issueId: request.issueId,
        leaseEpoch: request.leaseEpoch,
        workflowRunIds: request.workflowRunId ? [request.workflowRunId] : [],
      };
      // Detach just this issue from the coordinator and block delayed adapter
      // preparation before sending any cancellation messages.
      pi.events.emit(ISSUE_HALT_EVENT, notice);
      const pending = new Set(notice.workflowRunIds);
      let warning: string | null = null;
      if (pending.size > 0) {
        warning = await new Promise<string | null>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = (message: string | null) => {
            if (timer) clearTimeout(timer);
            off();
            resolve(message);
          };
          const off = pi.events.on("workgraph:v1:run:cancelled", (raw) => {
            const value = raw as Record<string, unknown> | null;
            if (
              !value ||
              value.protocolVersion !== 1 ||
              value.issueId !== request.issueId ||
              typeof value.workflowRunId !== "string"
            )
              return;
            pending.delete(value.workflowRunId);
            if (pending.size === 0) finish(null);
          });
          timer = setTimeout(
            () =>
              finish(
                "The issue is halted, but its worker did not confirm stopping. It may still be finishing a command.",
              ),
            CANCEL_TIMEOUT_MS,
          );
          for (const workflowRunId of [...pending]) {
            pi.events.emit("workgraph:v1:run:cancel", {
              protocolVersion: 1,
              messageId: randomUUID(),
              occurredAt: new Date().toISOString(),
              workflowRunId,
              issueId: request.issueId,
              reason: "Halted by the user",
            });
          }
        });
      }
      ctx.ui.setStatus(
        CONTROL_STATUS_KEY,
        JSON.stringify({ requestId: request.requestId, warning }),
      );
    },
  });
}
