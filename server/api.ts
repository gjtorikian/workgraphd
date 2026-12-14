import { followUpIssue, haltIssue, withIssueControl } from "./issueControl.ts";
import { attentionItems } from "./attention.ts";
import { buildLaunchArgs } from "./launch.ts";
import { issuePullRequest } from "../shared/pullRequest.ts";
import { REVIEW_PREFIX } from "../shared/review.ts";
import { isReviewQueue } from "../shared/source.ts";
import { cleanCheck } from "../shared/check.ts";
import { issueTitle } from "../shared/title.ts";
import { skipsPlan, triageMarks, type Triage } from "./triage.ts";
import { checkForReady, resolveCheck } from "./projectCheck.ts";
/**
 * The HTTP surface from CONTRACT.md. Every handler resolves a registered
 * project first (404 otherwise), delegates the interesting work to the module
 * that owns it, and answers errors as `{ error }` with the status the guard
 * chose.
 */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { raw, Router, type Request, type Response } from "express";
import type {
  ApproveRequest,
  CreateIssueRequest,
  ImportResult,
  Issue,
  SetStatusRequest,
  WorkgraphLaunchConfig,
  WorkgraphSettingsView,
  RiskTier,
} from "../shared/types.ts";
import {
  ACCEPTED_MIMES,
  extensionForMime,
  readAttachment,
  writeAttachment,
} from "./attachments.ts";
import { chooseFolder, isPickerAvailable } from "./chooseFolder.ts";
import { importUrlsFrom } from "./imports.ts";
import { buildTimeline } from "./timeline.ts";
import { readPlanArtifact } from "./planArtifacts.ts";
import { normalizeIssue, withLiveness } from "./normalize.ts";
import { getPiOptions } from "./piOptions.ts";
import { listPiSkills } from "./piSkills.ts";
import {
  displayPath,
  readExecutorPins,
  readProjectTiers,
  readUserTiers,
  userTiersLocation,
  writeUserTiers,
} from "./piSettings.ts";
import type { Registry, RegistryEntry } from "./registry.ts";
import type { ReviewJob } from "./reviewer.ts";
import type { RunManager } from "./runs.ts";
import type { ProjectStore } from "./projectStore.ts";
import { applySteps, inSessionSteps, keepSteps, stepsView } from "./steps.ts";
import type { MergeResult } from "./pullRequests.ts";
import { addComment, listComments, showIssue } from "./store.ts";
import { collectWork } from "./work.ts";
import {
  approve,
  createStarted,
  deleteIssue,
  HttpError,
  setStatus,
  uiActor,
} from "./workgraph.ts";

const RISK_TIERS: readonly RiskTier[] = ["low", "medium", "high"];
const SETTABLE_STATUSES: readonly SetStatusRequest["status"][] = [
  "open",
  "in_progress",
  "blocked",
  "closed",
];

function body(req: Request): Record<string, unknown> {
  const value: unknown = req.body;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Priorities are 0–4. Out-of-range and non-numeric input is clamped or
 * dropped rather than rejected: priority is a hint on a form, and refusing a
 * whole approval over "P9" would be theatre. Undefined means "leave it alone".
 */
function clampPriority(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(4, Math.max(0, Math.trunc(value)));
}

/** `~` expansion is the difference between a usable path field and a 400. */
function resolveRepoPath(input: string): string {
  const expanded = input.startsWith("~")
    ? path.join(os.homedir(), input.slice(1))
    : input;
  return path.resolve(expanded.trim());
}

export function createApiRouter(
  registry: Registry,
  store: ProjectStore,
  runs: RunManager,
  broadcast: {
    projectsChanged: () => void;
    /** The run manager's onChange is wired to this in index.ts; the routes
     * themselves never broadcast — state changes do. */
    runChanged: (projectId: string) => void;
  },
  /** server/imports.ts runImport, pre-bound to its deps by index.ts — the
   * route stays a thin guard like every other handler here. */
  runImportFn: (
    entry: RegistryEntry,
    urls: string[],
    opts: { force: boolean; instructions?: string },
  ) => Promise<ImportResult>,
  /** server/reviewer.ts: the queue behind the Review PR step. */
  reviewer: { request(job: ReviewJob): void },
  /** Called after the steps table is saved. Switching automatic review on
   * should act on the cards already waiting, not only on the next one. */
  onStepsSaved: () => void = () => undefined,
  /** server/triage.ts: says which new work is low priority and can skip its
   * plan. Absent means everything is planned. */
  triage: Triage = { chances: async () => new Map() },
  /** server/pullRequests.ts: the Merge button on a review card. */
  mergePullRequest: (
    entry: RegistryEntry,
    url: string,
  ) => Promise<MergeResult> = async () => {
    throw new HttpError(501, "This server cannot merge pull requests.");
  },
): Router {
  const router = Router();

  function requireProject(req: Request): RegistryEntry {
    const id = String(req.params.id ?? "");
    const entry = registry.get(id);
    if (!entry) throw new HttpError(404, `No registered project ${id}`);
    return entry;
  }

  /**
   * Re-read after a write so the next GET is not serving the pre-write cache.
   * This server's own writes do not move the store's change token (it only
   * tracks other processes), so the poll would never pick them up. The
   * broadcast is left to the store's digest check — the client that made the
   * write already has the new issue in its response.
   */
  function afterWrite(projectId: string): void {
    store.refresh(projectId);
  }

  /** The issue as stored, or null. Guards read it; the write that follows
   * answers the 404 for an issue that is not there. */
  function issueOrNull(entry: RegistryEntry, iid: string): Issue | null {
    const raw = showIssue(entry.path, iid);
    return raw ? normalizeIssue(raw) : null;
  }

  const checkView = async (entry: RegistryEntry) =>
    (await resolveCheck(entry, registry.getCheck(entry.id))).view;

  const handle =
    (fn: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response): void => {
      fn(req, res).catch((e: unknown) => {
        if (e instanceof HttpError) {
          res.status(e.status).json({ error: e.message });
          return;
        }
        const message = e instanceof Error ? e.message : String(e);
        console.error(
          `[pi-workgraph-ui] ${req.method} ${req.path}: ${message}`,
        );
        res.status(500).json({ error: message });
      });
    };

  router.get(
    "/projects",
    handle(async (_req, res) => {
      res.json(store.summaries());
    }),
  );

  router.post(
    "/projects",
    handle(async (req, res) => {
      const raw = body(req).path;
      if (typeof raw !== "string" || raw.trim() === "") {
        throw new HttpError(400, "A project path is required");
      }
      const abs = resolveRepoPath(raw);
      // Any directory can be watched. One with no work store yet is not an
      // error — it shows as empty, and its first issue creates the store.
      try {
        const stat = await fs.stat(abs);
        if (!stat.isDirectory()) throw new Error("not a directory");
      } catch {
        throw new HttpError(400, `${abs} is not a directory`);
      }
      const entry = await registry.add(abs);
      store.sync();
      broadcast.projectsChanged();
      const summary = store.summary(entry.id);
      if (!summary)
        throw new HttpError(500, "Project vanished after registering");
      res.json(summary);
    }),
  );

  // The native folder chooser, so nobody has to type an absolute path. This
  // ONLY returns a path — registering it is still `POST /projects`, which
  // keeps the validation in one place. `{ path: null }` means the user
  // dismissed the dialog, which is a normal outcome and not an error.
  router.post(
    "/choose-folder",
    handle(async (_req, res) => {
      if (!isPickerAvailable()) {
        throw new HttpError(
          501,
          "The folder chooser needs macOS — register the project by path instead",
        );
      }
      res.json(await chooseFolder());
    }),
  );

  // How the human arranged the left rail: sections and the order within them.
  // Deliberately NOT `/projects/layout` — that path would be shadowed by
  // `/projects/:id` the moment someone reorders the routes, and this endpoint
  // is about the list as a whole rather than about one project.
  router.get(
    "/projects-layout",
    handle(async (_req, res) => {
      res.json(registry.getLayout());
    }),
  );

  router.put(
    "/projects-layout",
    handle(async (req, res) => {
      // The registry coerces the shape; ids are not checked against the
      // registered set on purpose. A layout is only ever a view over what
      // /projects returns, so a stale id is inert rather than an error — the
      // rail drops it on render and stops writing it back.
      const saved = await registry.setLayout(body(req));
      broadcast.projectsChanged();
      res.json(saved);
    }),
  );

  router.delete(
    "/projects/:id",
    handle(async (req, res) => {
      const entry = requireProject(req);
      // Unregistering only forgets the path; the repo and its work store are
      // the user's, and nothing here deletes them.
      await registry.remove(entry.id);
      store.sync();
      broadcast.projectsChanged();
      res.json({ ok: true });
    }),
  );

  router.post(
    "/projects/:id/issues",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const input = body(req) as Partial<CreateIssueRequest>;
      const description =
        typeof input.description === "string" && input.description.trim()
          ? input.description
          : undefined;
      // A title left out is taken from the description (shared/title.ts).
      const title = issueTitle(input.title, description);
      if (!title)
        throw new HttpError(
          400,
          "An issue needs a title, or a description to take one from",
        );
      const priority = clampPriority(input.priority);
      // There is no draft step: a new issue is ready from its first moment.
      // A repo where this work could not pass refuses here, before anything
      // exists.
      const check = await checkForReady(
        entry,
        registry.getCheck(entry.id),
        null,
        undefined,
        "create",
      );
      // Low priority work skips its plan. With no verdict it is planned.
      const chance = (
        await triage.chances([
          { key: "new", repo: entry.name, title, description },
        ])
      ).get("new");
      // Initializes the repo's work store when this is its first issue.
      const issue = createStarted(
        entry.path,
        {
          title,
          description,
          priority,
          metadata: { ...triageMarks(chance), ...check },
        },
        !skipsPlan(chance),
      );
      afterWrite(entry.id);
      res.json(withLiveness(issue));
    }),
  );

  // Import Linear, GitHub, or Slack links: `url` for one, `urls` for several.
  // This is the ONLY way work enters from outside: the Import dialog calls it
  // for a pasted link, and an outside tool that decides what to bring in
  // calls it the same way, usually with a batch. Nothing in this server goes
  // looking for work on its own. An imported issue starts at once; a pull
  // request becomes a review card. One
  // URL can expand to many issues (a Linear project/filter view imports each
  // matching issue), so the response reports what was created, what already
  // had a card in this repo, and any degradation (missing credentials).
  router.post(
    "/projects/:id/import",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const input = body(req);
      const urls = importUrlsFrom(input);
      // A link that already has a card here is skipped, so a caller that
      // repeats itself creates nothing. `force` is the explicit way past that.
      const force = input.force;
      if (force !== undefined && typeof force !== "boolean") {
        throw new HttpError(400, "force must be a boolean");
      }
      // What to do with the pull requests named: the same text, and the same
      // limit, as a card's Follow up.
      const instructions = input.instructions;
      if (
        instructions !== undefined &&
        (typeof instructions !== "string" ||
          instructions.trim() === "" ||
          instructions.length > 20_000)
      ) {
        throw new HttpError(
          400,
          "instructions must be 1 to 20,000 characters of text",
        );
      }
      res.json(
        await runImportFn(entry, urls, {
          force: force === true,
          ...(instructions ? { instructions: instructions.trim() } : {}),
        }),
      );
    }),
  );

  // Images dropped into the New-issue description. The file IS the request
  // body (multipart would need a new dependency); the original filename rides
  // in ?name= and only shapes the stored slug — type and extension come from
  // the validated content-type.
  router.post(
    "/projects/:id/attachments",
    raw({ type: "image/*", limit: "15mb" }),
    handle(async (req, res) => {
      const entry = requireProject(req);
      const mime = String(req.headers["content-type"] ?? "");
      if (!extensionForMime(mime)) {
        throw new HttpError(
          400,
          `content-type must be one of ${ACCEPTED_MIMES.join(", ")}`,
        );
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new HttpError(400, "An image body is required");
      }
      const name =
        typeof req.query.name === "string" && req.query.name.trim()
          ? req.query.name
          : "image";
      const saved = await writeAttachment(entry.path, name, mime, req.body);
      res.json({
        markdownPath: saved.markdownPath,
        url:
          `/api/projects/${encodeURIComponent(entry.id)}` +
          `/attachments/${encodeURIComponent(saved.fileName)}`,
      });
    }),
  );

  router.get(
    "/projects/:id/attachments/:name",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const found = await readAttachment(entry.path, String(req.params.name));
      if (!found) throw new HttpError(404, "No such attachment");
      // Stored names carry a random suffix, so a URL's content never changes.
      res
        .set("content-type", found.mime)
        .set("cache-control", "private, max-age=31536000, immutable")
        .send(found.data);
    }),
  );

  router.post(
    "/projects/:id/issues/:iid/approve",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const input = body(req) as Partial<ApproveRequest>;
      const riskTier = input.riskTier;
      const iid = String(req.params.iid);
      const current = issueOrNull(entry, iid);
      const acceptance =
        typeof input.acceptanceCriteria === "string"
          ? input.acceptanceCriteria
          : undefined;
      // Optional: absent means "no risk asserted", which pi-workgraph resolves
      // to medium on its own. A PRESENT value still has to be a real tier —
      // silently dropping a typo would weaken the judgment gate invisibly.
      if (riskTier !== undefined && !RISK_TIERS.includes(riskTier)) {
        throw new HttpError(
          400,
          `riskTier must be one of ${RISK_TIERS.join(", ")}, or omitted`,
        );
      }
      // A check typed in the dialog is the repo's from now on: the next
      // card approved here should not have to be asked.
      if (input.check !== undefined) {
        const cleaned = cleanCheck(input.check);
        if ("problem" in cleaned) throw new HttpError(400, cleaned.problem);
        if (cleaned.check) await registry.setCheck(entry.id, cleaned.check);
      }
      const check = await checkForReady(
        entry,
        registry.getCheck(entry.id),
        current,
        riskTier,
        "approve",
      );
      const issue = await withIssueControl(entry.path, iid, () =>
        approve(
          entry.path,
          iid,
          {
            riskTier,
            acceptanceCriteria: acceptance,
            // Left out, the card keeps the priority it has.
            priority: clampPriority(input.priority),
          },
          check,
        ),
      );
      afterWrite(entry.id);
      res.json(withLiveness(issue));
    }),
  );

  router.post(
    "/projects/:id/issues/:iid/status",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const status = body(req).status as SetStatusRequest["status"] | undefined;
      if (!status || !SETTABLE_STATUSES.includes(status)) {
        throw new HttpError(
          400,
          `status must be one of ${SETTABLE_STATUSES.join(", ")}`,
        );
      }
      const issue = await withIssueControl(
        entry.path,
        String(req.params.iid),
        () => setStatus(entry.path, String(req.params.iid), { status }),
      );
      afterWrite(entry.id);
      res.json(withLiveness(issue));
    }),
  );

  router.delete(
    "/projects/:id/issues/:iid",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const iid = String(req.params.iid);
      const { warning } = await withIssueControl(entry.path, iid, async () => {
        const halted = await haltIssue(entry.path, iid, (request) =>
          runs.haltIssue(entry.id, request),
        );
        if (halted.warning) throw new HttpError(409, halted.warning);
        await deleteIssue(entry.path, iid);
        return { warning: halted.warning };
      });
      afterWrite(entry.id);
      res.json({ ok: true, ...(warning ? { warning } : {}) });
    }),
  );

  router.post(
    "/projects/:id/issues/:iid/halt",
    handle(async (req, res) => {
      const entry = requireProject(req),
        iid = String(req.params.iid);
      const result = await withIssueControl(entry.path, iid, () =>
        haltIssue(entry.path, iid, (request) =>
          runs.haltIssue(entry.id, request),
        ),
      );
      afterWrite(entry.id);
      res.json({ ...result, issue: withLiveness(result.issue) });
    }),
  );

  router.post(
    [
      "/projects/:id/issues/:iid/follow-up",
      "/projects/:id/issues/:iid/decision",
    ],
    handle(async (req, res) => {
      const entry = requireProject(req),
        iid = String(req.params.iid),
        input = body(req);
      if (typeof input.instructions !== "string")
        throw new HttpError(400, "Follow-up instructions are required.");
      const instructions = input.instructions;
      const answering = req.path.endsWith("/decision");
      if (
        answering &&
        (typeof input.decisionId !== "string" || !input.decisionId)
      )
        throw new HttpError(400, "A decision request ID is required.");
      const check = await checkForReady(
        entry,
        registry.getCheck(entry.id),
        issueOrNull(entry, iid),
        undefined,
        "follow-up",
      );
      const result = await withIssueControl(entry.path, iid, () =>
        followUpIssue(
          entry.path,
          iid,
          instructions,
          (request) => runs.haltIssue(entry.id, request),
          answering ? (input.decisionId as string) : undefined,
          check,
        ),
      );
      let warning = result.warning;
      if (runs.status(entry.id).autoPaused)
        warning = "Follow-up saved. Start the stopped project to dispatch.";
      else if (runs.status(entry.id).state === "stopping")
        warning =
          "Follow-up saved. The coordinator is stopping; launch it again to run this issue.";
      if (
        !runs.status(entry.id).autoPaused &&
        ["stopped", "exited", "failed-to-start"].includes(
          runs.status(entry.id).state,
        )
      ) {
        try {
          await runs.launch(entry.id);
        } catch (e) {
          warning = [
            warning,
            `Follow-up saved, but the coordinator could not start: ${e instanceof Error ? e.message : String(e)}`,
          ]
            .filter(Boolean)
            .join(" ");
        }
      }
      afterWrite(entry.id);
      res.json({ issue: withLiveness(result.issue), warning });
    }),
  );

  /**
   * The Review PR step: hand a review card's pull request to Pi with the
   * instructions and skills saved for that step. Answers as soon as the
   * review is queued; the findings arrive on the card as a comment.
   */
  router.post(
    "/projects/:id/issues/:iid/review",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const iid = String(req.params.iid);
      const raw = showIssue(entry.path, iid);
      if (!raw) throw new HttpError(404, `No issue ${iid} in this repo`);
      const issue = normalizeIssue(raw);
      if (!isReviewQueue(issue)) {
        throw new HttpError(
          400,
          "Only a pull request review card can be reviewed this way.",
        );
      }
      const pr = issuePullRequest(issue);
      if (!pr) {
        throw new HttpError(400, "This card has no pull request link.");
      }
      if (issue.status === "closed") {
        throw new HttpError(409, "This card is closed. Reopen it to review.");
      }
      const step = stepsView(
        registry.getDefaults(),
        registry.getSteps(),
      ).prReview;
      reviewer.request({ project: entry, issueId: iid, prUrl: pr.url, step });
      afterWrite(entry.id);
      const after = showIssue(entry.path, iid);
      if (!after) throw new HttpError(404, `No issue ${iid} in this repo`);
      res.json({ issue: withLiveness(normalizeIssue(after)) });
    }),
  );

  /**
   * The Merge button: the verdict of the person who read a review. It
   * approves the card's pull request and merges it on GitHub, as that person.
   * The merged pull request then ends the card (shared/columns.ts), so
   * nothing here changes the issue.
   */
  router.post(
    "/projects/:id/issues/:iid/merge",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const iid = String(req.params.iid);
      const issue = issueOrNull(entry, iid);
      if (!issue) throw new HttpError(404, `No issue ${iid} in this repo`);
      // A card with a follow-up is work in progress: its run does the merge.
      if (!isReviewQueue(issue) || issue.metadata.workgraph_followup_at) {
        throw new HttpError(
          400,
          "Only a pull request review card can be merged this way.",
        );
      }
      const pr = issuePullRequest(issue);
      if (!pr) {
        throw new HttpError(400, "This card has no pull request link.");
      }
      const result = await mergePullRequest(entry, pr.url);
      const merged = result.status?.state === "MERGED";
      // Null method: someone merged it on GitHub first. That is not this
      // card's act, so Activity gets no entry for it.
      if (result.method) {
        try {
          addComment(
            entry.path,
            iid,
            `${REVIEW_PREFIX} merged ${JSON.stringify({ prUrl: pr.url, method: result.method, approved: result.approved, merged })}`,
            uiActor(),
          );
        } catch (e) {
          console.error(`[pi-workgraph-ui] merge audit failed for ${iid}:`, e);
        }
      }
      afterWrite(entry.id);
      res.json({
        issue: withLiveness(
          store.issuesCached(entry.id).find((i) => i.id === iid) ?? issue,
        ),
        merged,
      });
    }),
  );

  router.get(
    "/projects/:id/issues/:iid/timeline",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const issueId = String(req.params.iid);
      // An unknown issue has no comments either, so resolve it first and
      // answer a 404 rather than an empty trail that looks like a quiet issue.
      if (!showIssue(entry.path, issueId)) {
        throw new HttpError(404, `No issue ${issueId} in this repo`);
      }
      res.json(buildTimeline(listComments(entry.path, issueId)));
    }),
  );

  router.get(
    "/projects/:id/issues/:iid/planner-files/:eventId/:index",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const issueId = String(req.params.iid);
      if (!showIssue(entry.path, issueId))
        throw new HttpError(404, `No issue ${issueId} in this repo`);
      const events = buildTimeline(listComments(entry.path, issueId));
      res
        .set("cache-control", "no-store")
        .json(
          await readPlanArtifact(
            entry.path,
            events,
            String(req.params.eventId),
            Number(req.params.index),
          ),
        );
    }),
  );

  /**
   * The all-repos board: every watched repo's issues, as the project store
   * last read them. That is at most one poll behind any coordinator's write,
   * and the store pushes `project-refreshed` the moment a repo changes.
   */
  router.get(
    "/work",
    handle(async (_req, res) => {
      res.json(
        collectWork(
          {
            projects: store.summaries(),
            issuesFor: (id) => store.issuesCached(id),
            runFor: (id) => runs.status(id),
          },
          Date.now(),
        ),
      );
    }),
  );

  // Every card that needs a person, for whoever would rather ask than watch.
  // See server/attention.ts.
  router.get(
    "/attention",
    handle(async (_req, res) => {
      res.json(
        attentionItems(
          registry.list(),
          (id) => store.issuesCached(id),
          Date.now(),
        ),
      );
    }),
  );

  /** The tier table plus where it lives and which repos shadow it. */
  async function workgraphSettingsView(): Promise<WorkgraphSettingsView> {
    const entries = registry.list();
    const shadowed = await Promise.all(
      entries.map(
        async (entry) =>
          Object.keys(await readProjectTiers(entry.path)).length > 0,
      ),
    );
    const location = await userTiersLocation();
    return {
      path: displayPath(location.file),
      key: location.key,
      tiers: await readUserTiers(),
      overriddenIn: entries
        .filter((_entry, index) => shadowed[index])
        .map((entry) => ({ projectId: entry.id, name: entry.name })),
    };
  }

  // Model selection is pi-workgraph's: the `tiers` table in the user's Pi
  // settings. This UI shows that table and edits it in place — it keeps no
  // model choices of its own and passes none to a run.
  router.get(
    "/workgraph-settings",
    handle(async (_req, res) => {
      res.json(await workgraphSettingsView());
    }),
  );

  router.put(
    "/workgraph-settings",
    handle(async (req, res) => {
      await writeUserTiers(body(req).tiers);
      res.json(await workgraphSettingsView());
    }),
  );

  router.get(
    "/pi/options",
    handle(async (_req, res) => {
      res.json(await getPiOptions());
    }),
  );

  router.get(
    "/workgraph-defaults",
    handle(async (_req, res) => {
      res.json(registry.getDefaults());
    }),
  );

  router.put(
    "/workgraph-defaults",
    handle(async (req, res) => {
      // What the steps table holds is saved from that table only; see
      // keepSteps.
      const config = keepSteps(
        registry.getDefaults(),
        body(req) as WorkgraphLaunchConfig,
      );
      try {
        buildLaunchArgs(config);
      } catch (error) {
        throw new HttpError(
          400,
          error instanceof Error ? error.message : String(error),
        );
      }
      const saved = await registry.setDefaults(config);
      broadcast.projectsChanged();
      res.json(saved);
    }),
  );

  // The steps table: which Pi skills each phase's agent is told to use.
  // One table, several homes — see server/steps.ts.
  // The table, with the phases that some repo's Pi settings keep in the
  // coordinator's own session (server/steps.ts inSessionSteps).
  const stepsTable = async () => {
    const repos = await Promise.all(
      registry.list().map(async (entry) => ({
        name: entry.name,
        pins: await readExecutorPins(entry.path),
      })),
    );
    return stepsView(
      registry.getDefaults(),
      registry.getSteps(),
      inSessionSteps(registry.getDefaults(), repos),
    );
  };

  router.get(
    "/steps",
    handle(async (_req, res) => {
      res.json(await stepsTable());
    }),
  );

  router.put(
    "/steps",
    handle(async (req, res) => {
      const next = applySteps(registry.getDefaults(), body(req));
      try {
        buildLaunchArgs(next.defaults);
      } catch (error) {
        throw new HttpError(
          400,
          error instanceof Error ? error.message : String(error),
        );
      }
      await registry.setSteps(next.stored, next.defaults);
      broadcast.projectsChanged();
      onStepsSaved();
      res.json(await stepsTable());
    }),
  );

  // The check each repo's runs use: typed here, read from the repo's own Pi
  // settings, or worked out from its files. See shared/check.ts.
  router.get(
    "/checks",
    handle(async (_req, res) => {
      res.json(await Promise.all(registry.list().map(checkView)));
    }),
  );

  router.get(
    "/projects/:id/check",
    handle(async (req, res) => {
      res.json(await checkView(requireProject(req)));
    }),
  );

  // An empty command forgets what was typed; the repo goes back to its own
  // settings or to what is detected. Runs already going keep the check they
  // started with, as they keep everything else they were launched with.
  router.put(
    "/projects/:id/check",
    handle(async (req, res) => {
      const entry = requireProject(req);
      const cleaned = cleanCheck(body(req));
      if ("problem" in cleaned) throw new HttpError(400, cleaned.problem);
      await registry.setCheck(entry.id, cleaned.check);
      res.json(await checkView(entry));
    }),
  );

  /** Suggestions for the steps table; a name outside this list still works. */
  router.get(
    "/pi/skills",
    handle(async (_req, res) => {
      res.json(await listPiSkills());
    }),
  );

  // The run lifecycle. Guards live in the manager: 409 while a run is live,
  // 409 when the pi-workgraph preflight refuses, 404 for unknown projects
  // (requireProject answers that first with the standard message).
  router.post(
    "/projects/:id/run",
    handle(async (req, res) => {
      const entry = requireProject(req);
      res.json(await runs.launch(entry.id));
    }),
  );

  router.delete(
    "/projects/:id/run",
    handle(async (req, res) => {
      const entry = requireProject(req);
      res.json(await runs.stop(entry.id));
    }),
  );

  router.get(
    "/projects/:id/run",
    handle(async (req, res) => {
      const entry = requireProject(req);
      res.json(runs.status(entry.id));
    }),
  );

  return router;
}
