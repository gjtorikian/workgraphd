import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { setGhRunner } from "../github.ts";
import { hash, Journal, type Receipt } from "./journal.ts";
import {
  mergeBinding,
  resolveVerified,
  unresolved,
  verifyMerge,
} from "./reconcile.ts";

it("reads only a matching PR, resolves one uncertain receipt and retains the original response", async () => {
  const journal = new Journal(":memory:", () => {});
  const target = { projectId: "demo", issueId: "abc" };
  const headSha = "f".repeat(40),
    url = "https://github.com/org/repo/pull/15";
  const scope = hash(target.projectId, target.issueId);
  const cmd: Receipt = {
    commandId: randomUUID(),
    hostId: "host",
    state: "unknown",
    summary:
      "GitHub did not merge PR #15: Pull request org/repo#15 is not mergeable: the base branch policy prohibits the merge.",
    results: [],
    warnings: [],
  };
  const issues = [{ target, pullRequest: { url, headSha } }];
  const db = journal.db;
  let state = "MERGED",
    head = headSha;
  const calls: string[][] = [];
  const prev = setGhRunner(async (_, args) => {
    calls.push([...args]);
    return JSON.stringify({
      url,
      headRefOid: head,
      state,
      mergedAt: state === "MERGED" ? "2026-12-14T08:00:00.000Z" : undefined,
    });
  });
  try {
    journal.reserve({ ...cmd, state: "pending" }, "hash", scope);
    expect(() => unresolved(db, cmd.commandId, "host")).toThrow();
    journal.finish(cmd, 502);
    expect(() => unresolved(db, cmd.commandId, "other")).toThrow();
    const record = unresolved(db, cmd.commandId, "host");
    expect(mergeBinding(cmd, "other", issues)).toBeUndefined();
    expect(mergeBinding(cmd, scope, [...issues, ...issues])).toBeUndefined();
    expect(
      mergeBinding({ ...cmd, summary: "Lost connection" }, scope, issues),
    ).toBeUndefined();
    await expect(verifyMerge(".", record, [])).rejects.toThrow(
      "Cannot identify",
    );
    head = "a".repeat(40);
    await expect(verifyMerge(".", record, issues)).rejects.toThrow("differs");
    state = "OPEN";
    head = headSha;
    expect((await verifyMerge(".", record, issues)).summary).toContain(
      "still open",
    );
    const timeout = {
      ...record,
      receipt: {
        ...cmd,
        mergeTarget: { ...target, headSha, url },
        summary: "Lost connection",
      },
    };
    await expect(verifyMerge(".", timeout, issues)).rejects.toThrow(
      "not confirmed",
    );
    state = "MERGED";
    const result = await verifyMerge(".", record, issues);
    expect(result.summary).toContain("merged");
    expect(journal.unknown()).toHaveLength(1);
    expect(
      calls.every((call) => call.slice(0, 3).join(" ") === "pr view " + url),
    ).toBe(true);
    resolveVerified(db, record, result.evidence);
    expect(() => resolveVerified(db, record, "new result")).toThrow();
    expect(journal.unknown()).toHaveLength(0);
    expect(journal.receipt(cmd.commandId)).toMatchObject({
      body: { ...cmd, resolution: result.evidence },
      status: 502,
      digest: "hash",
    });
  } finally {
    setGhRunner(prev);
    db.close();
  }
});
