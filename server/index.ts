/**
 * Server entrypoint: registry + issue store + HTTP API + the /ws fan-out.
 *
 * The socket carries `ServerEvent` frames only — the client refetches on
 * receipt, so there is no delta protocol to keep in sync.
 */
// MUST stay first: everything below may read process.env at import time.
import { profile, release, validate, insideSandbox } from "./admin.ts";
import { Tasks } from "./v1/tasks.ts";
import { Worktrees } from "./v1/worktrees.ts";
import { Briefs } from "./v1/brief.ts";
import { TASKS } from "./v1/taskPlan.ts";
import { Journal } from "./v1/journal.ts";
import { Observer } from "./v1/observer.ts";
import { View } from "./v1/view.ts";
import { Commands } from "./v1/commands.ts";
import { transport, api } from "./v1/http.ts";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer, type WebSocket } from "ws";
import type { RiskTier, ServerEvent } from "../shared/types.ts";
import {
  issuePullRequest,
  parsePullRequestUrl,
} from "../shared/pullRequest.ts";
import { createApiRouter } from "./api.ts";
import { createAutoReview } from "./autoReview.ts";
import { createAutoRun } from "./autoRun.ts";
import {
  createPullRequestPoller,
  fetchGithubPullRequest,
  fetchPullRequestCommits,
  mergeGithubPullRequest,
} from "./github.ts";
import { runImport } from "./imports.ts";
import { createLane, tierModelArgs } from "./oneShot.ts";
import { createTriage } from "./triage.ts";
import { createMergeCheck } from "./mergeCheck.ts";
import { createOutcomeRecorder } from "./outcomes.ts";
import {
  PullRequestCache,
  createPullRequestMerger,
  createPullRequestTracker,
} from "./pullRequests.ts";
import { followUpIssue, withIssueControl } from "./issueControl.ts";
import { executorsEnv } from "./launch.ts";
import { normalizeIssue } from "./normalize.ts";
import { readExecutorPins } from "./piSettings.ts";
import { checkForReady, resolveCheck } from "./projectCheck.ts";
import { Registry, type RegistryEntry } from "./registry.ts";
import { createReviewer } from "./reviewer.ts";
import { stepsView } from "./steps.ts";
import { createRunManager } from "./runs.ts";
import { ProjectStore } from "./projectStore.ts";
import { closeAllStores, showIssue } from "./store.ts";

const active = process.env.WORKGRAPHD_MODE === "active";
const legacy = active && process.argv.includes("--legacy");
const reviewUrl = process.env.WORKGRAPHD_REVIEW_URL;
const reviewHead = process.env.WORKGRAPHD_REVIEW_HEAD;
const reviewSession =
  reviewUrl && reviewHead
    ? {
        url: reviewUrl,
        headSha: reviewHead,
        allowMerge: process.env.WORKGRAPHD_REVIEW_MERGE === "1",
      }
    : undefined;
const PORT = Number(process.env.WORKGRAPHD_PORT || (active ? 4517 : 4520));
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535)
  throw Error("Invalid port");
const identity = profile(PORT);
const data = validate(undefined, active);
if (
  reviewUrl !== undefined ||
  reviewHead !== undefined ||
  process.env.WORKGRAPHD_REVIEW_MERGE === "1"
) {
  if (
    !reviewSession ||
    !active ||
    legacy ||
    data.projects.length !== 1 ||
    parsePullRequestUrl(reviewSession.url)?.url !== reviewSession.url ||
    !/^[a-f0-9]{40}$/.test(reviewSession.headSha) ||
    process.env.WORKGRAPH_STORE !== "repo"
  )
    throw Error("Expected one isolated review with an exact URL and revision");
}
if (active && (PORT !== 4517 || reviewSession)) {
  if (
    !process.env.WORKGRAPHD_SANDBOX ||
    !data.projects.every((p) => insideSandbox(p.path))
  )
    throw Error("Use port 4517 for cutover or an isolated WORKGRAPHD_SANDBOX");
}
let automating = false,
  draining = false;

const app = express();

const http = createServer(app);
const wss = new WebSocketServer({ noServer: true });
const transportV1 = transport(app, http, wss, PORT, identity, legacy);
app.use(express.json({ limit: "2mb" }));
const metadataOnly = new Set(
  (process.env.WORKGRAPHD_METADATA_ONLY || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean),
);
for (const id of metadataOnly) {
  if (!data.projects.some((p) => p.id === id))
    throw Error("Unknown metadata-only project " + id);
}
const journal = new Journal(
  path.join(process.env.WORKGRAPHD_STATE_DIR!, "state.db"),
  (change) => {
    transportV1.change(change);
    if (change.topic === "work" && !draining) view.briefs?.schedule();
    if (change.topic === "work" && change.projectId === TASKS)
      view.worktrees?.evaluate(TASKS);
  },
  metadataOnly,
);
const observer = new Observer(journal);
const sockets = new Set<WebSocket>();

function broadcastEvent(event: ServerEvent): void {
  transportV1.change({ topic: "work" });
  const frame = JSON.stringify(event);
  for (const socket of sockets) {
    if (socket.readyState === socket.OPEN) socket.send(frame);
  }
}

wss.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", () => sockets.delete(socket));
});

const registry = new Registry();
const pullRequests = new PullRequestCache();
// The store broadcasts only when a read moved the content digest, so a
// heartbeat that changes nothing a client draws never becomes a refetch.
const store = new ProjectStore(
  registry,
  (projectId) => {
    broadcastEvent({ type: "project-refreshed", projectId });
    // Forward reference is safe: nothing is read before store.start().
    if (!automating || draining) return;
    view.briefs?.schedule();
    commands.evaluatePushes(projectId);
    autoRun.evaluate(projectId);
    autoReview.evaluate(projectId);
    mergeCheck.evaluate(projectId);
    outcomes.evaluate(projectId);
    view.worktrees?.evaluate(projectId);
  },
  (issue) => {
    const ref = issuePullRequest(issue);
    return ref ? pullRequests.get(ref.url) : undefined;
  },
);

const broadcast = {
  projectsChanged: () => broadcastEvent({ type: "projects-changed" }),
  runChanged: (projectId: string) =>
    broadcastEvent({ type: "run-changed", projectId }),
};

// One long-lived `pi --mode rpc` coordinator per project. The event is
// notification-only — clients refetch the run status on receipt.
const runs = createRunManager({
  onActivity: (id, e) => journal.activity(id, e),
  onChild: (id, e) => observer.child(id, e),
  registry,
  onChange: (id) => broadcast.runChanged(id),
  // Each coordinator is told its repo's check, so nobody is asked for one at
  // approval (server/projectCheck.ts). It is also told where each pinned role
  // runs when the user's pins name an executor it does not have
  // (server/launch.ts executorsEnv).
  projectEnv: async (id) => {
    const entry = registry.get(id);
    if (!entry) return {};
    const [check, pins] = await Promise.all([
      resolveCheck(entry, registry.getCheck(id)),
      readExecutorPins(entry.path),
    ]);
    return {
      ...check.env,
      WORKGRAPH_OBSERVE_CHILDREN: "1",
      ...executorsEnv(registry.getLaunchConfig(), pins),
    };
  },
});
// Coordinators come and go with the work (see autoRun.ts). Human Launch/Stop
// route through it so a Stop sticks instead of being undone a minute later.
const autoRun = createAutoRun({
  paused: journal.pauses(),
  onPause: (id, on) => journal.pause(id, on),
  registry,
  issuesFor: (id) => store.issuesCached(id),
  runs,
});
const runsApi = {
  ...runs,
  launch: autoRun.manualLaunch,
  stop: autoRun.manualStop,
  status: autoRun.status,
};

// External-source ingestion happens only when it is asked for: a link pasted
// into the Import dialog, or an outside tool calling the same endpoint. An
// imported issue is created ready, so it surfaces through the store's own
// digest broadcast and the repo's coordinator picks it up.
// This server runs one headless model session at a time.
const oneShotLane = createLane();
// New work is triaged as it arrives: low priority work skips its plan. Pi
// makes the call with its own credentials (server/triage.ts).
const triage = createTriage();
const ingestDeps = {
  store,
  triage,
  // Refused here, nothing is imported, instead of every run stopping at the
  // check gate later.
  check: (entry: RegistryEntry, riskTier: RiskTier | undefined) =>
    checkForReady(entry, registry.getCheck(entry.id), null, riskTier, "import"),
  // An import that says what to do with its pull requests starts them the
  // way a card's own Follow up would.
  followUp: async (entry: RegistryEntry, issueId: string, text: string) => {
    // Refused here, the card stays as imported and the import's notes say
    // why, instead of the run stopping at the check gate later.
    const raw = showIssue(entry.path, issueId);
    const check = await checkForReady(
      entry,
      registry.getCheck(entry.id),
      raw ? normalizeIssue(raw) : null,
      undefined,
      "follow-up",
    );
    await withIssueControl(entry.path, issueId, () =>
      followUpIssue(
        entry.path,
        issueId,
        text,
        (request) => runs.haltIssue(entry.id, request),
        undefined,
        check,
      ),
    );
  },
};
// The Review PR step: a review card's pull request, handed to Pi when asked.
// It runs on the reviewer tier, the model a workflow review would use.
const reviewer = createReviewer({
  journal,
  modelArgs: (repoPath) => tierModelArgs(repoPath, "reviewer"),
  onChanged: (projectId) => store.refresh(projectId),
  lane: oneShotLane,
});
// A review card that has never been reviewed gets its review without anyone
// opening it (see autoReview.ts), unless that is switched off under Steps.
const prReviewStep = () =>
  stepsView(registry.getDefaults(), registry.getSteps()).prReview;
const autoReview = createAutoReview({
  registry,
  issuesFor: (id) => store.issuesCached(id),
  step: prReviewStep,
  request: (job) => {
    if (automating && !draining) reviewer.request(job);
  },
});
// The host's private tasks share the same bounded, linked-only poller.
// This virtual entry has no checkout, coordinator or subscription.
const pullRequestPoller = createPullRequestPoller({
  registry: {
    list: () => [
      ...registry.list(),
      ...(view.tasks
        ? [
            {
              id: TASKS,
              name: "Tasks",
              path: process.env.WORKGRAPHD_STATE_DIR!,
            },
          ]
        : []),
    ],
  },
  check: createPullRequestTracker({
    cache: pullRequests,
    issuesFor: (id) => store.issuesCached(id),
    linksFor: (id) => (id === TASKS ? (view.tasks?.linkedPulls() ?? []) : []),
    fetch: fetchGithubPullRequest,
    onChanged: (id) => {
      if (id === TASKS && view.tasks) {
        if (view.tasks.linkedPulls().length)
          journal.change({ topic: "work", projectId: TASKS });
      } else {
        store.pullRequestsChanged(id);
        // Revisit a previously locked or dirty checkout even when the
        // cached merge did not change. No extra GitHub calls.
        view.worktrees?.evaluate(id);
      }
    },
  }),
});
// A card that comes to need a person gets that question asked at once, so a
// card whose pull request is merged never says "needs you" (mergeCheck.ts).
const mergeCheck = createMergeCheck({
  issuesFor: (id) => store.issuesCached(id),
  check: async (id) => {
    const entry = registry.get(id);
    if (entry) await pullRequestPoller.check(entry);
  },
});

// A closed card whose pull request merged or closed gets its outcome record:
// did the work that the gate accepted need more before it landed? One read
// of the pull request's commits per merged card (server/outcomes.ts).
const outcomes = createOutcomeRecorder({
  registry,
  issuesFor: (id) => store.issuesCached(id),
  commits: fetchPullRequestCommits,
  onRecorded: (id) => store.refresh(id),
});

// The Merge button on a review card. It is the one write to GitHub, and it
// runs only when a person asks for it.
const mergePullRequest = createPullRequestMerger({
  cache: pullRequests,
  merge: mergeGithubPullRequest,
  fetch: fetchGithubPullRequest,
  onChanged: (id) => store.pullRequestsChanged(id),
});

const view = new View(
  identity.hostId,
  identity.instanceId,
  active,
  registry,
  store,
  runsApi.status,
  pullRequests,
  journal,
  reviewSession,
);
const commands = new Commands(view, {
  runs: runsApi,
  reviewer,
  step: prReviewStep,
  triage,
  ingest: ingestDeps,
});
api(app, view, commands);
if (legacy) {
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use(
    "/api",
    createApiRouter(
      registry,
      store,
      runsApi,
      broadcast,
      (entry, urls, opts) =>
        runImport(entry, urls, ingestDeps, undefined, opts),
      reviewer,
      () => autoReview.evaluateAll(),
      triage,
      mergePullRequest,
    ),
  );

  // An unmatched /api path answers JSON, not Express's HTML 404 page — the
  // client parses every API response as `{ error }`.
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "No such endpoint" });
  });

  if (process.env.WORKGRAPHD_LEGACY_DIST) {
    const dist = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      process.env.WORKGRAPHD_LEGACY_DIST,
    );
    app.use(express.static(dist));
    // Express 5 routes through path-to-regexp, which rejects a bare "*" with
    // `Missing parameter name at index 1` and takes the process down at boot.
    // A fallback middleware needs no path pattern at all. It sits after the
    // /api handlers, so it only ever sees client-side routes.
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      res.sendFile(path.join(dist, "index.html"));
    });
  }
}
async function main(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen({ port: PORT, host: "127.0.0.1", exclusive: true }, () => {
      http.off("error", reject);
      resolve();
    });
  });
  await registry.load();
  await pullRequests.load();
  if (registry.list().length !== data.projects.length)
    throw Error("Registry changed during startup");
  view.init();
  if (active && !reviewSession && !registry.get(TASKS))
    view.tasks = new Tasks(journal, registry, triage, pullRequests, (id) =>
      commands.evaluateEditPush(id),
    );
  if (active && !reviewSession) {
    view.worktrees = new Worktrees(view, () =>
      transportV1.change({ topic: "work" }),
    );
    view.refreshPulls = async () => {
      await pullRequestPoller.pollOnce();
      await view.worktrees?.idle();
    };
  }
  identity.bind();
  if (active && !reviewSession) {
    // A review that was queued or running when the last server stopped is not
    // running now. With automatic review on, its card goes back to never
    // reviewed and is picked up again below; otherwise the card says the
    // review stopped, instead of showing "Reviewing" forever. This comes
    // before the first read of the repos, which is what starts reviews.
    const retry = prReviewStep().auto;
    const stale = reviewer.reconcile(registry.list(), { retry });
    if (stale > 0) {
      console.log(
        retry
          ? `[workgraphd] ${stale} unfinished pull request review(s) will run again`
          : `[workgraphd] marked ${stale} unfinished pull request review(s) as stopped`,
      );
    }
    automating = true;
  }
  store.start();
  if (active && !reviewSession) {
    autoRun.start();
    autoReview.start();
    pullRequestPoller.start();
  }
  view.tasks?.start();
  if (view.tasks) view.worktrees?.evaluate(TASKS);
  if (active && !reviewSession) {
    view.briefs = new Briefs(view);
    journal.observe(() => view.briefs!.capture());
  }
  transportV1.ready();
  setInterval(() => journal.observe(() => journal.prune()), 600_000).unref();
  // The Inbox gives a snapshot five seconds. Record larger stalls when
  // timers resume, even if no request handler was able to log a failure.
  const intervalMs = 5000;
  let last = Date.now();
  let lastCpu = process.cpuUsage();
  setInterval(() => {
    const now = Date.now();
    const cpu = process.cpuUsage();
    const gap = now - last;
    if (gap >= 2 * intervalMs) {
      const usedMs = Math.round(
        (cpu.user + cpu.system - lastCpu.user - lastCpu.system) / 1000,
      );
      console.warn(
        `[workgraphd] ${new Date(now).toISOString()} timer delayed by ${gap - intervalMs} ms (process CPU ${usedMs} ms over ${gap} ms)`,
      );
    }
    last = now;
    lastCpu = cpu;
    if (gap > 30000) {
      store.poll();
      transportV1.change({ topic: "resync" });
    }
  }, intervalMs).unref();
  console.log(
    "workgraphd " + (active ? "active" : "observer") + " " + identity.endpoint,
  );
}
async function shutdown() {
  if (draining) return;
  draining = true;
  automating = false;
  transportV1.stop();
  const stoppingCleanup = view.worktrees?.stop();
  const stoppingTasks = view.tasks?.stop();
  http.close();
  autoRun.stop();
  autoReview.stop();
  pullRequestPoller.stop();
  const deadline = new Promise<void>((resolve) =>
    setTimeout(resolve, 15000).unref(),
  );
  await Promise.race([
    deadline,
    Promise.allSettled([...commands.inFlight, stoppingTasks, stoppingCleanup]),
  ]);
  await Promise.race([
    deadline,
    Promise.allSettled(
      registry
        .list()
        .filter((p) =>
          ["starting", "running"].includes(runs.status(p.id).state),
        )
        .map((p) => runs.stop(p.id)),
    ),
  ]);
  runs.killAll();
  pullRequestPoller.killAll();
  reviewer.killAll();
  view.briefs?.stop();
  store.stop();
  closeAllStores();
  journal.close();
  release();
  process.exit(0);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => void shutdown());
process.on("exit", () => {
  runs.killAll();
  pullRequestPoller.killAll();
  reviewer.killAll();
});
main().catch((e) => {
  console.error("Startup failed", e.message);
  process.exit(1);
});
