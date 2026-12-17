import { previewDelivery, resultDiff, pushRequest } from "./delivery.ts";
import { timingSafeEqual } from "node:crypto";
import express, { type Express, type ErrorRequestHandler } from "express";
import type { IncomingMessage, Server } from "node:http";
import { WebSocketServer } from "ws";
import { planTasks, TASKS, type PlanRequest } from "./taskPlan.ts";
import { batchLinks, batchChoice, planReviews } from "./reviewBatch.ts";
import { resolveSlackReviews, slackReviewRequest } from "./slackReview.ts";
import { parseSlackUrl } from "../slack.ts";
import { namedWorkspaces } from "./workspaces.ts";
import { discover } from "./discover.ts";
import { quality } from "./quality.ts";
import { allCommands, View } from "./view.ts";
import { validator, type Commands } from "./commands.ts";
import { clean, type Change } from "./journal.ts";
import { HttpError } from "../httpError.ts";
type Profile = { token: string; hostId: string; instanceId: string };
export function transport(
  app: Express,
  http: Server,
  legacy: WebSocketServer,
  port: number,
  profile: Profile,
  compat: boolean,
) {
  const { hostId, instanceId } = profile;
  const ws = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  let ready = false;
  function allowed(req: IncomingMessage) {
    const host = req.headers.host,
      origin = req.headers.origin;
    return (
      ready &&
      ["127.0.0.1:" + port, "localhost:" + port].includes(host || "") &&
      (!origin || origin === "http://" + host)
    );
  }
  const authorized = (req: IncomingMessage) => {
    const left = Buffer.from(req.headers.authorization || ""),
      right = Buffer.from("Bearer " + profile.token);
    return left.length === right.length && timingSafeEqual(left, right);
  };
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!allowed(req))
      return void res
        .status(403)
        .json({ code: "forbidden", message: "Local requests only" });
    if (/^\/api\/v1(?:\/|$)/i.test(req.path)) {
      if (!authorized(req))
        return void res
          .status(401)
          .json({ code: "unauthorized", message: "Invalid Workgraph token" });
    } else if (!compat)
      return void res
        .status(404)
        .json({ code: "not_found", message: "Only /api/v1 is enabled" });
    next();
  });
  http.on("upgrade", (req, socket, head) => {
    const server =
      compat && req.url === "/ws"
        ? legacy
        : req.url === "/api/v1/changes" && authorized(req)
          ? ws
          : null;
    if (!allowed(req) || !server) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    server.handleUpgrade(req, socket, head, (client) =>
      server.emit("connection", client, req),
    );
  });
  ws.on("connection", (client) => {
    client.on("error", () => client.terminate());
    client.on("message", () => client.close(1008));
    client.send(JSON.stringify({ hostId, instanceId, topic: "ready" }));
  });
  function change(frame: Change) {
    if (!ready) return;
    const data = JSON.stringify({ hostId, instanceId, ...frame });
    for (const s of ws.clients)
      if (s.readyState === 1) {
        if (s.bufferedAmount > 128 * 1024) s.terminate();
        else s.send(data);
      }
  }
  return {
    change,
    ready: () => {
      ready = true;
    },
    stop() {
      ready = false;
      for (const s of [...ws.clients, ...legacy.clients]) s.terminate();
    },
  };
}
function integer(n: unknown, min: number, max: number, dflt: number) {
  if (n === undefined) return dflt;
  if (
    typeof n !== "string" ||
    !/^\d+$/.test(n) ||
    Number(n) < min ||
    Number(n) > max
  )
    throw new HttpError(400, "Invalid cursor or limit");
  return Number(n);
}
export function api(app: Express, v: View, c: Commands) {
  const r = express.Router();
  app.use("/api/v1", r);
  const { hostId, instanceId } = v;
  let slackLastSeen: string | undefined;
  let slackReactions:
    | {
        seenAt: string;
        mode: string;
        review: string | null;
        work: string | null;
        last?: { at: string; action: string; outcome: string };
      }
    | undefined;
  r.get("/meta", (_, res) =>
    res.json({
      hostId,
      instanceId,
      apiMajor: 1,
      serverVersion: "0.1.0",
      slackLastSeen,
      slackReactions,
      capabilities: [
        "changes",
        ...(v.tasks
          ? [
              "host-tasks",
              "review-batches",
              "review-edits",
              "review-edit-push",
              "review-latest",
              "manual-delivery",
              "pr-push",
              "named-workspaces",
              "slack-review-links",
              "slack-thread-imports",
            ]
          : []),
        "history",
        "review-targets",
        "slack-last-seen",
        ...(v.briefs
          ? ["brief", "stats", "linked-pr-status", "slack-reactions"]
          : []),
        ...(v.active && !v.reviewSession ? ["discover"] : []),
        ...(v.reviewSession ? ["review-session"] : []),
        v.active ? "commands" : "observer",
      ],
      commands: v.reviewSession
        ? [
            "review",
            "review-again",
            ...(v.reviewSession.allowMerge ? ["merge"] : []),
          ]
        : v.active
          ? allCommands.filter(
              (name) =>
                !!v.tasks ||
                (name !== "review-batch" &&
                  name !== "review-edits" &&
                  name !== "run" &&
                  !name.startsWith("workspace-")),
            )
          : [],
    }),
  );
  r.get("/work", (req, res) => {
    const snapshot = v.snapshot(req.query.include === "all");
    if (req.get("X-Workgraph-Client") === "slack")
      slackLastSeen = new Date().toISOString();
    res.json(snapshot);
  });
  const validSlack = validator("ReactionStatus");
  r.post("/slack/status", (req, res) => {
    if (!v.briefs || req.get("X-Workgraph-Client") !== "slack")
      throw new HttpError(403, "Requires the active Slack adapter.");
    const body = req.body;
    if (!validSlack(req.body) || body.hostId !== hostId)
      throw new HttpError(400, "Invalid reaction status or wrong host.");
    // Keep only the last live heartbeat in memory. Never accept Slack message
    // content, channel names, tokens, workspace or user IDs.
    const { mode, review, work, last } = body;
    slackLastSeen = new Date().toISOString();
    slackReactions = { seenAt: slackLastSeen, mode, review, work, last };
    res.json({ hostId });
  });
  r.get("/brief", (req, res) => {
    if (!v.briefs)
      throw new HttpError(403, "Briefs require the active work host.");
    res.json(v.briefs.read(integer(req.query.hours, 1, 720, 0)));
  });
  const validRead = validator("BriefRead");
  r.post("/brief/read", (req, res) => {
    if (!v.briefs)
      throw new HttpError(403, "Briefs require the active work host.");
    const body = req.body;
    if (!validRead(req.body) || body.hostId !== hostId)
      throw new HttpError(400, "Invalid brief cursor or wrong host.");
    res.json(v.briefs.mark(body.cursor));
  });
  r.get("/stats", (_req, res) => {
    if (!v.briefs)
      throw new HttpError(403, "Statistics require the active work host.");
    res.json(quality(v));
  });
  r.post("/pull-requests/refresh", async (req, res) => {
    if (!v.refreshPulls)
      throw new HttpError(403, "PR tracking requires the active work host.");
    if (req.body?.hostId !== hostId || Object.keys(req.body).length !== 1)
      throw new HttpError(400, "Provide the work host ID.");
    await v.refreshPulls();
    res.json(v.snapshot(true));
  });
  r.get("/discover", async (req, res) => {
    if (!v.active || v.reviewSession)
      throw new HttpError(403, "Discovery requires the active work host.");
    const kind = req.query.kind ?? "all";
    if (kind !== "all" && kind !== "reviews" && kind !== "assigned")
      throw new HttpError(400, "Invalid discovery filter.");
    res.json(await discover(v, kind));
  });
  r.get("/workspaces", (_, res) => {
    if (!v.tasks || v.reviewSession)
      throw new HttpError(403, "Named workspaces unavailable.");
    res.json({ hostId, workspaces: namedWorkspaces() });
  });
  const validPlan = validator("PlanRequest");
  r.post("/task-plans", async (req, res) => {
    if (!v.tasks) throw new HttpError(403, "Host tasks unavailable.");
    if (
      !validPlan(req.body) ||
      (req.body as { hostId: string }).hostId !== v.hostId
    )
      throw new HttpError(400, "Invalid task request or wrong host.");
    const request = req.body as PlanRequest;
    if (request.reviewTarget) {
      if (
        v.reviewSession ||
        !v.active ||
        req.get("X-Workgraph-Client") === "slack"
      )
        throw new HttpError(
          403,
          "Use the active operator Inbox for local edits.",
        );
      if (request.scratch || request.readOnly || request.paths || request.after)
        throw new HttpError(400, "Local edits use only the reviewed checkout.");
      const choice = v.tasks.previewEdits(
        request.reviewTarget,
        request.description,
      );
      return void res.json({ hostId, choices: [choice] });
    }
    const automatic =
      !request.scratch && !request.paths?.length && !request.after?.length;
    // Reactions are a separate client. They already supply exact GitHub
    // links or explicit scratch tasks and don't use the operator's Pi login.
    const slack = automatic ? slackReviewRequest(request.description) : null;
    if (slack && req.get("X-Workgraph-Client") === "slack")
      throw new HttpError(400, "Supply a GitHub PR URL from the Slack bot.");
    const links = slack ? await resolveSlackReviews(slack) : [];
    if (
      links.length > 1 ||
      (!slack && automatic && batchLinks(request.description).length)
    ) {
      // Slack supplies just the canonical links. No message text goes to Pi.
      const action = await planReviews(
        v,
        slack ? "review " + links.join("\n") : request.description,
      );
      return void res.json({
        hostId,
        ...(slack ? { via: "slack" } : {}),
        choices: [batchChoice(action)],
      });
    }
    const url = slack
      ? links[0]
      : automatic &&
        /^(?:(?:(?:can|could|would) you )?(?:please )?review\s+)?(https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*)(?:\/(?:changes|files))?\/?\s*[?!.]?$/i.exec(
          request.description.trim(),
        )?.[1];
    if (url) {
      const matches = await v.targets({ url });
      if (matches.length !== 1)
        throw new HttpError(409, "Choose one open pull request.");
      const row = matches[0]!;
      return void res.json({
        hostId,
        ...(slack ? { via: "slack" } : {}),
        choices: [
          {
            label:
              row.projectId !== TASKS || "workspaceVersion" in row
                ? "Private review · read-only checkout"
                : "Private review · patch only",
            location: row.url + " · " + row.headSha.slice(0, 8),
            action: { ...row, kind: "review" },
          },
        ],
      });
    }
    res.json({
      hostId,
      choices: await planTasks(v.registry, request, v.repos),
    });
  });
  r.get("/projects/:p/issues/:i", async (req, res) => {
    const { p, i } = req.params;
    const detail =
      p === TASKS && v.tasks ? v.tasks.detail(i) : await v.detail(p, i);
    res.json({
      ...detail,
      ...(detail.issue.pullRequest?.state === "MERGED"
        ? v.worktrees?.detail(p, i, detail.workspace)
        : {}),
    });
  });
  r.get("/projects/:p/issues/:i/delivery", (req, res) => {
    if (!v.active || v.reviewSession)
      throw new HttpError(403, "Delivery requires the active host.");
    res.json({
      hostId,
      ...previewDelivery(v.deliverySource(req.params.p, req.params.i)),
    });
  });
  r.get("/projects/:p/issues/:i/diff", (req, res) => {
    if (req.params.p === TASKS && v.tasks)
      return void res.json({ hostId, ...v.tasks.diff(req.params.i) });
    const source = v.deliverySource(req.params.p, req.params.i);
    res.json({ hostId, target: source.target, diff: resultDiff(source) });
  });
  r.get("/projects/:p/issues/:i/timeline", (req, res) => {
    const { p, i } = req.params;
    if (p !== TASKS || !v.tasks) v.raw(p, i);
    const start = integer(req.query.cursor, 0, Number.MAX_SAFE_INTEGER, 0),
      limit = integer(req.query.limit, 1, 500, 100);
    if (p === TASKS && v.tasks) {
      const rows = v.tasks.timeline(i);
      return void res.json({
        entries: rows.slice(start, start + limit),
        nextCursor: start + limit < rows.length ? start + limit : undefined,
      });
    }
    const all = v.history(p, i);
    const entries = all.slice(start, start + limit).map((e) => ({
      at: e.at,
      kind: e.kind,
      summary: clean(e.label + " " + (e.detail || "")),
      actor: e.actor ?? undefined,
      runId: e.workflowRunId,
      executionId: e.executionId,
    }));
    res.json({
      entries,
      nextCursor:
        start + limit < all.length ? String(start + limit) : undefined,
    });
  });
  r.get("/traces/:id/events", (req, res) =>
    res.json(
      v.journal.page(
        req.params.id,
        integer(req.query.after, 0, Number.MAX_SAFE_INTEGER, 0),
        integer(req.query.limit, 1, 500, 100),
      ),
    ),
  );
  r.get("/artifacts/:id", async (req, res) => {
    const read = v.artifacts.get(req.params.id);
    if (!read)
      throw new HttpError(404, "Unknown artifact. Refresh issue details.");
    res.json(await read());
  });
  r.get("/review-targets", async (req, res) => {
    if (Object.values(req.query).some((x) => typeof x !== "string"))
      throw new HttpError(400, "Invalid query");
    res.json(await v.targets(req.query as Record<string, string>));
  });
  r.get("/commands/:id", (req, res) => {
    const reply = c.lookup(req.params.id);
    res
      .status(reply.status >= 400 ? 200 : reply.status)
      .json("receipt" in reply.data ? reply.data.receipt : reply.data);
  });
  r.post("/commands", async (req, res) => {
    const action = req.body?.action;
    // A reaction can start work or a private review. Only an explicit
    // operator command from Workgraph can grant publication on a PR.
    const fromSlack = req.get("X-Workgraph-Client") === "slack";
    if (
      fromSlack &&
      (![
        "import",
        "create",
        "follow-up",
        "run",
        "review",
        "review-batch",
      ].includes(action?.kind) ||
        action?.pushReviewedHead ||
        (action?.kind === "follow-up" &&
          typeof action.instructions === "string" &&
          pushRequest(action.instructions)))
    )
      throw new HttpError(
        403,
        "Slack reactions can start local work and private reviews only.",
      );
    if (
      fromSlack &&
      action?.kind === "import" &&
      Array.isArray(action.urls) &&
      action.urls.some(
        (url: unknown) => typeof url === "string" && parseSlackUrl(url),
      )
    )
      throw new HttpError(
        400,
        "The Slack bot must supply its own message text or a GitHub URL.",
      );
    const reply = await c.submit(req.body);
    res.status(reply.status).json(reply.data);
  });
  r.use((_, res) =>
    res.status(404).json({ code: "not_found", message: "Unknown API route" }),
  );
  const errors: ErrorRequestHandler = (err, _, res, _next) => {
    const status =
      err instanceof HttpError
        ? err.status
        : err?.type === "entity.parse.failed"
          ? 400
          : 503;
    const code =
      err instanceof HttpError && "code" in err
        ? err.code
        : (
            {
              400: "invalid_request",
              403: "forbidden",
              404: "not_found",
              409: "conflict",
              410: "history_expired",
            } as Record<number, string>
          )[status] || "unavailable";
    res.status(status).json({
      code,
      message:
        err instanceof HttpError
          ? clean(err.message)
          : status === 400
            ? "Invalid JSON"
            : "Operation unavailable",
      earliestSeq: err.earliestSeq,
    });
  };
  app.use("/api/v1", errors);
}
