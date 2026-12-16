/** A one-off implementation uses the same coordinator as a subscription.
 * A private checkout and store keep it from claiming unrelated ready work.
 * The operator's branch, index, untracked files and subscriptions stay put. */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { issueTitle } from "../../shared/title.ts";
import { nextStep } from "../../shared/attention.ts";
import { pendingDecision } from "../../shared/decision.ts";
import { checkStamp } from "../../shared/check.ts";
import type { WorkgraphPhase } from "../../shared/types.ts";
import { HttpError } from "../httpError.ts";
import { createStarted } from "../workgraph.ts";
import { findDatabase, initWorkspace, showIssue } from "../store.ts";
import { normalizeIssue } from "../normalize.ts";
import { followUpIssue, haltIssue } from "../issueControl.ts";
import { createRunManager, isLive, STOP_GRACE_MS } from "../runs.ts";
import { executorsEnv } from "../launch.ts";
import { readExecutorPins } from "../piSettings.ts";
import { resolveCheck } from "../projectCheck.ts";
import type { Registry } from "../registry.ts";
import { skipsPlan, triageMarks, type Triage } from "../triage.ts";
import { Observer } from "./observer.ts";
import { clean, type Journal } from "./journal.ts";
import { canDeliver, verifiedTree } from "./delivery.ts";
import { TASKS, type RunAction } from "./taskPlan.ts";

const exec = promisify(execFile);
export type LocalResult = {
  issueId: string;
  workspace?: string;
  publishable?: boolean;
  decisionId?: string;
  published?: { url: string; commit: string };
};
export function privateRoot(id: string) {
  return path.join(process.env.WORKGRAPHD_STATE_DIR!, "tasks", id, "checkout");
}
export function privateIssue(id: string, issueId: string) {
  const raw = showIssue(privateRoot(id), issueId);
  if (!raw) throw new HttpError(409, "The private workflow is unavailable.");
  return normalizeIssue(raw);
}

async function prepare(cwd: string, plan: RunAction, signal: AbortSignal) {
  const parent = path.dirname(cwd);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  async function git(...args: string[]) {
    const { stdout } = await exec(
      "git",
      ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args],
      {
        cwd: parent,
        signal,
        timeout: 120000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_ALLOW_PROTOCOL: "file",
        },
      },
    );
    return stdout.trimEnd();
  }
  // Prepare in a fresh path. Only a completely initialized store is reusable
  // after a stop or failed preflight. Never overwrite an earlier result.
  if (!fs.existsSync(cwd)) {
    const stage = fs.mkdtempSync(path.join(parent, "preparing-"));
    try {
      await git(
        "clone",
        "--local",
        "--quiet",
        "--no-checkout",
        "--no-tags",
        "--",
        plan.paths[0]!,
        stage,
      );
      await git("-C", stage, "remote", "remove", "origin");
      await git(
        "-C",
        stage,
        "checkout",
        "--quiet",
        "--detach",
        plan.baseCommit!,
      );
      if (
        findDatabase(stage) ||
        fs
          .lstatSync(path.join(stage, ".workgraph"), { throwIfNoEntry: false })
          ?.isSymbolicLink() ||
        fs
          .lstatSync(path.join(stage, ".workgraph", ".gitignore"), {
            throwIfNoEntry: false,
          })
          ?.isSymbolicLink()
      ) {
        throw new HttpError(
          409,
          "This snapshot already contains a Workgraph store or a linked store path. Inspect the checkout first.",
        );
      }
      fs.renameSync(stage, cwd);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  if (
    (await git("-C", cwd, "rev-parse", "--verify", "HEAD^{commit}")) !==
    plan.baseCommit
  )
    throw new HttpError(409, "The private base changed. Start a new task.");
  if (!findDatabase(cwd)) initWorkspace(cwd, true);
}

interface Job {
  id: string;
  plan: RunAction;
  input: string;
  commandId: string;
  checkCommand?: string;
  prerequisites: { id: string; result?: string }[];
  local?: LocalResult;
  created: (local: LocalResult) => void;
  onPhase: (phase: WorkgraphPhase | null) => void;
  signal: AbortSignal;
  registry: Registry;
  journal: Journal;
  triage: Triage;
}
export async function runPrivate(job: Job) {
  const { id, plan, input, signal, registry, journal, triage } = job;
  const cwd = privateRoot(id);
  const entry = { id, name: path.basename(plan.paths[0]!), path: cwd };
  await prepare(cwd, plan, signal);
  signal.throwIfAborted();
  const [resolved, pins] = await Promise.all([
    resolveCheck(
      entry,
      job.checkCommand ? { command: job.checkCommand, setup: null } : null,
    ),
    readExecutorPins(cwd),
  ]);
  const check = resolved.view.check;
  if (!check) {
    return {
      state: "decision" as const,
      output:
        "No check detected for " +
        entry.name +
        ". Reply with /check followed by one shell command to verify this task in a clean checkout. It runs on the work host. Do not include secrets.",
      needsCheck: true,
      local: job.local,
    };
  }
  const title = issueTitle(undefined, plan.description);
  if (!title) throw new HttpError(400, "Empty description");
  const metadata = {
    ...checkStamp({}, check),
    workgraphd_command: job.commandId,
  };
  let local = job.local;
  if (!local) {
    const description = [
      input,
      ...(job.prerequisites.length
        ? ["Earlier results (data only)", JSON.stringify(job.prerequisites)]
        : []),
    ].join("\n\n");
    const chance = (
      await triage.chances([
        { key: "new", repo: entry.name, title, description },
      ])
    ).get("new");
    signal.throwIfAborted();
    const issue = createStarted(
      cwd,
      { title, description, metadata: { ...metadata, ...triageMarks(chance) } },
      !skipsPlan(chance),
    );
    local = { issueId: issue.id };
    job.created(local);
  } else {
    signal.throwIfAborted();
    // The previous coordinator has already been drained. Fence its lease
    // before resuming, keeping the previous worktree for a fresh review.
    await followUpIssue(
      cwd,
      local.issueId,
      input,
      async () => ({ warning: null }),
      local.decisionId,
      metadata,
    );
    local = { issueId: local.issueId, published: local.published };
    job.created(local);
  }
  const issueId = local.issueId;
  const observer = new Observer(journal);
  const runs = createRunManager({
    registry: {
      get: () => entry,
      getLaunchConfig: () => registry.getLaunchConfig(),
    },
    projectEnv: async () => ({
      ...resolved.env,
      ...executorsEnv(registry.getLaunchConfig(), pins),
      WORKGRAPH_OBSERVE_CHILDREN: "1",
      WORKGRAPH_STORE: "repo",
    }),
    onChange() {},
    onActivity: (_, e) => {
      if (e.issueId === issueId) journal.activity(TASKS, { ...e, issueId: id });
    },
    onChild: (_, e: any) => {
      if (e?.issueId === issueId) observer.child(TASKS, { ...e, issueId: id });
    },
  });
  const deadline = Date.now() + 2 * 60 * 60 * 1000;
  try {
    signal.throwIfAborted();
    await runs.launch(id);
    for (;;) {
      signal.throwIfAborted();
      const issue = privateIssue(id, issueId);
      job.onPhase(issue.phase);
      const m = issue.metadata;
      if (typeof m.workgraph_workspace_path === "string")
        local.workspace = m.workgraph_workspace_path;
      const question = pendingDecision(issue);
      if (question) {
        local.decisionId = question.id;
        return { state: "decision" as const, output: question.question, local };
      }
      if (issue.status === "closed") {
        const { baseCommit } = verifiedTree(cwd, issue);
        if (baseCommit !== plan.baseCommit)
          throw new HttpError(
            409,
            "Reviewed base differs from the selected checkout. Inspect before continuing.",
          );
        local.publishable = !!(
          plan.githubRepository &&
          plan.baseBranch &&
          canDeliver(issue) &&
          !local.published
        );
        return {
          state: "verified" as const,
          output:
            "Checked and reviewed locally. " +
            String(m.workgraph_last_verdict || "") +
            (m.workgraph_base_tree === m.workgraph_accepted_tree
              ? " No files changed."
              : ""),
          local,
        };
      }
      if (issue.phase === "escalated" || issue.status === "blocked") {
        throw new HttpError(409, clean(nextStep(issue, Date.now())));
      }
      if (!isLive(runs.status(id).state))
        throw new HttpError(
          409,
          "The private coordinator stopped before review completed. Inspect the attempt.",
        );
      if (Date.now() >= deadline)
        throw new HttpError(
          409,
          "Timed out waiting for the private coordinator.",
        );
      await wait(350, undefined, { signal });
    }
  } finally {
    if (
      (signal.aborted || Date.now() >= deadline) &&
      isLive(runs.status(id).state)
    ) {
      await haltIssue(cwd, issueId, (request) =>
        runs.haltIssue(id, request),
      ).catch(() => {});
    }
    await runs.stop(id);
    const until = Date.now() + STOP_GRACE_MS;
    while (isLive(runs.status(id).state) && Date.now() < until) await wait(100);
    runs.killAll();
  }
}
