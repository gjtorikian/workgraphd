import {
  deliveryIntent,
  mergeIntent,
  publish,
  pushIntent,
  pushRequest,
  waitingForDelivery,
  type Deliver,
} from "./delivery.ts";
import { pushTarget, pushReceipt, pushVerified, queuePush } from "./push.ts";
import { reviewPlan } from "../../shared/plan-review.ts";
import fs from "node:fs";
import { parse } from "yaml";
import Ajv from "ajv/dist/2020.js";
import formats from "ajv-formats";
import { isReviewQueue } from "../../shared/source.ts";
import { issuePullRequest } from "../../shared/pullRequest.ts";
import { issueTitle } from "../../shared/title.ts";
import { reviewState, reviewInFlight } from "../../shared/review.ts";
import { createStarted, approveSync, uiActor } from "../workgraph.ts";
import { followUpIssue, haltIssue, withIssueControl } from "../issueControl.ts";
import { atomic, patchIssue, addComment, deleteIssue } from "../store.ts";
import { HttpError } from "../httpError.ts";
import { checkForReady } from "../projectCheck.ts";
import { skipsPlan, triageMarks, type Triage } from "../triage.ts";
import { runImport, type IngestDeps } from "../imports.ts";
import {
  mergeGithubPullRequest,
  fetchGithubPullRequest,
  githubIssueContext,
  headFor,
} from "../github.ts";
import type { RunManager } from "../runs.ts";
import type { Reviewer } from "../reviewer.ts";
import { latestReviewNote } from "../reviewNotes.ts";
import type { PrReviewStep } from "../../shared/steps.ts";
import { bind, pullFix, TASKS, type RunAction } from "./taskPlan.ts";
import { projectIdFor } from "../registry.ts";
import { checkoutPath, register, unregister } from "./projects.ts";
import { changeWorkspace } from "./workspaces.ts";
import {
  planReviews,
  latestReviewHead,
  latestReviewIntent,
} from "./reviewBatch.ts";
import { unresolved, verifyMerge, resolveVerified } from "./reconcile.ts";
import { View, planAt } from "./view.ts";
import { clean, hash, type Receipt, type Target } from "./journal.ts";
export const schemas = parse(
  fs.readFileSync(
    new URL("../../contract/openapi.yaml", import.meta.url),
    "utf8",
  ),
).components.schemas;
const ajv = new Ajv({ strict: false });
formats(ajv);
export const validator = (name: string) =>
  ajv.compile({
    components: { schemas },
    $ref: "#/components/schemas/" + name,
  });
const valid = validator("Command");
interface Action {
  kind: string;
  pushReviewedHead?: string;
  receiptId?: string;
  name?: string;
  workspaceVersion?: string;
  target?: Target;
  projectId?: string;
  path?: string;
  decisionId?: string;
  instructions?: string;
  planId?: string;
  feedback?: string;
  description?: string;
  priority?: number;
  acceptanceCriteria?: string;
  version?: string;
  url?: string;
  urls?: string[];
  force?: boolean;
  headSha?: string;
}
type Command = { hostId: string; commandId: string; action: Action };
interface Services {
  runs: RunManager;
  reviewer: Reviewer;
  step: () => PrReviewStep;
  triage: Triage;
  ingest: IngestDeps;
}
function conflict(
  msg = "Target changed. Refresh and inspect before resubmitting.",
): never {
  throw new HttpError(409, msg);
}
export class Commands {
  inFlight = new Set<Promise<unknown>>();
  constructor(
    readonly view: View,
    readonly deps: Services,
  ) {}
  lookup(id: string) {
    const old = this.view.journal.receipt(id);
    if (!old) throw new HttpError(404, "Receipt not found");
    return {
      status: old.status,
      data:
        old.status >= 400
          ? { code: old.code, message: old.body.summary, receipt: old.body }
          : old.body,
    };
  }
  async submit(input: unknown) {
    if (!this.view.active) throw new HttpError(403, "Read-only observer");
    if (!valid(input))
      throw new HttpError(400, "Invalid command. Check the v1 schema.");
    const { hostId, commandId, action: a } = input as Command;
    if (hostId !== this.view.hostId) conflict("Wrong host");
    const pin = this.view.reviewSession;
    if (
      pin &&
      (a.headSha !== pin.headSha ||
        (a.kind === "merge"
          ? !pin.allowMerge
          : a.url !== pin.url ||
            (a.kind !== "review" &&
              !(a.kind === "review-again" && a.instructions?.trim()))))
    )
      throw new HttpError(403, "Operation unavailable for this PR session");
    const digest = hash(input),
      j = this.view.journal;
    const previous = j.receipt(commandId);
    if (previous) {
      if (previous.digest !== digest)
        throw Object.assign(
          new HttpError(409, "Command ID reused with different content"),
          { code: "id_conflict" },
        );
      return this.lookup(commandId);
    }
    const root = a.kind === "project-add" ? checkoutPath(a.path!) : undefined;
    const p = root
      ? projectIdFor(root)
      : (a.projectId ?? a.target?.projectId ?? TASKS);
    const scope = hash(p, a.url ?? a.target?.issueId ?? a.receiptId ?? a.kind);
    const receipt: Receipt = {
      hostId,
      commandId,
      state: "pending",
      summary: "Accepted",
      results: [],
      warnings: [],
    };
    j.reserve(receipt, digest, scope);
    const task = withIssueControl("workgraphd", p, async () => {
      let external = false;
      try {
        if (j.unknown().some((u) => u.scope === scope))
          conflict("Inspect unresolved command");
        const request = ["run", "create"].includes(a.kind)
          ? a.description
          : ["follow-up", "answer", "review-edits"].includes(a.kind)
            ? a.instructions
            : undefined;
        const push = pushRequest(request);
        if (
          (push || pushIntent(request)) &&
          !a.pushReviewedHead &&
          !(p === TASKS && a.kind === "follow-up" && push === "push") &&
          (!push ||
            !["follow-up", "answer"].includes(a.kind) ||
            !a.target ||
            p === TASKS)
        )
          conflict(
            "Nothing pushed. Use push on a linked existing branch. For a new PR, preview the verified change with workg deliver REF.",
          );
        if (
          ["follow-up", "review-edits"].includes(a.kind) &&
          mergeIntent(request)
        )
          conflict(
            "Nothing merged. Open the PR review for the current commit and confirm the merge there. This task is unchanged.",
          );
        if (deliveryIntent(request))
          conflict(
            'Use "make a PR" on its own once the change is verified. Workgraph tracks checks after publication. This request started nothing.',
          );
        if (a.kind === "review-edits") {
          if (!this.view.tasks || p !== TASKS)
            throw new HttpError(400, "Choose a private review task.");
          await this.view.tasks.startEdits(a, receipt);
        } else if (a.kind === "review-batch") {
          if (!this.view.tasks)
            throw new HttpError(403, "Private review batches unavailable.");
          const fresh = await planReviews(this.view, a.description!);
          if (hash(fresh) !== hash(a))
            conflict(
              "PR, dependency or workspace changed. Preview again. Nothing queued.",
            );
          this.view.tasks.reviewBatch(fresh, receipt);
        } else if (a.kind === "reconcile") {
          const record = unresolved(j.db, a.receiptId!, hostId);
          const v = this.view;
          const result = await verifyMerge(
            process.env.WORKGRAPHD_STATE_DIR!,
            record,
            v.snapshot(true).issues,
          );
          await v.cache.save([result.status]);
          v.store.pullRequestsChanged(result.target.projectId);
          resolveVerified(j.db, record, result.evidence);
          receipt.summary =
            result.summary + ". Notice cleared. No GitHub changes.";
          receipt.results.push({
            projectId: result.target.projectId,
            issueId: result.target.issueId,
            outcome: "reconciled",
          });
        } else if (
          a.kind === "workspace-add" ||
          a.kind === "workspace-remove"
        ) {
          if (!this.view.tasks)
            throw new HttpError(403, "Named workspaces unavailable.");
          const adding = a.kind === "workspace-add";
          changeWorkspace(
            a.name!,
            adding ? { path: a.path! } : { version: a.version! },
          );
          receipt.summary = clean(
            adding
              ? "Named workspace " + a.name + ". Subscriptions unchanged."
              : "Removed workspace name " +
                  a.name +
                  ". Files and subscriptions unchanged.",
          );
        } else if (a.kind === "run") {
          const run = a as RunAction;
          if (!this.view.tasks)
            throw new HttpError(403, "Host tasks unavailable.");
          if (p === TASKS) {
            const issueContext = await githubIssueContext(
              run.description,
              process.cwd(),
            );
            // A request to change one PR starts from the PR head.
            const pull = pullFix(run);
            if (pull)
              await this.view.tasks.startPullFix(
                run,
                pull,
                receipt,
                issueContext,
              );
            else this.view.tasks.submit(run, receipt, { issueContext });
          } else {
            const check = () => {
              const fresh = bind(this.view.registry, {
                ...run,
                readOnly: run.mode === "inspect",
              });
              if (
                !fresh.projectId ||
                fresh.projectId !== p ||
                hash(fresh) !== hash(run)
              )
                conflict("Workspace changed. Preview again.");
            };
            check();
            await this.perform(
              { kind: "create", projectId: p, description: run.description },
              p,
              receipt,
              () => {},
              check,
            );
          }
        } else if (p === TASKS && this.view.tasks) {
          if (a.kind === "review" && !a.target) {
            const matches = await this.view.targets({ url: a.url });
            const match = matches[0];
            if (
              matches.length !== 1 ||
              !match ||
              match.projectId !== TASKS ||
              match.headSha !== a.headSha
            )
              conflict("PR or workspace changed. Preview again.");
            this.view.tasks.review(
              match.url,
              match.headSha,
              receipt,
              a.workspaceVersion,
            );
          } else if (
            a.kind === "follow-up" &&
            push === "push" &&
            !a.pushReviewedHead
          ) {
            await this.view.tasks.pushEdit(a.target!, receipt, () => {
              external = true;
            });
          } else if (a.pushReviewedHead) {
            conflict("Start edits from the reviewed PR first.");
          } else if (a.kind === "deliver") {
            await this.view.tasks.deliver(
              a as unknown as Deliver,
              receipt,
              () => {
                external = true;
              },
            );
          } else await this.view.tasks.control(a, receipt);
        } else if (root || a.kind === "project-remove") {
          await withIssueControl(
            "workgraphd-registry",
            "membership",
            async () => {
              if (root) return register(this.view, root, receipt);
              this.view.store.refresh(p);
              if (this.view.project(p).stale)
                throw new HttpError(503, "Store unavailable");
              await unregister(this.view, p, a.version!, receipt);
            },
          );
        } else
          await this.perform(a, p, receipt, (pending = true) => {
            external = pending;
          });
        if (receipt.state === "pending") receipt.state = "applied";
        if (receipt.summary === "Accepted")
          receipt.summary =
            receipt.results.map((r) => r.outcome).join(", ") || "Applied";
        if (
          a.kind !== "project-remove" &&
          this.view.status(p).autoPaused &&
          a.kind !== "stop-coordinator"
        )
          receipt.warnings.push(
            "Coordinator stopped. Start it explicitly to dispatch.",
          );
        j.finish(
          receipt,
          receipt.state === "partial" ? 409 : 200,
          receipt.state === "partial" ? "partial" : "",
        );
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 503;
        const unconfirmed = external || !(e instanceof HttpError);
        const message =
          e instanceof HttpError
            ? clean(e.message)
            : "Could not confirm the operation. Inspect the issue and receipt.";
        receipt.state = unconfirmed
          ? "unknown"
          : receipt.results.length || message.includes("saved in Activity")
            ? "partial"
            : "rejected";
        receipt.summary = receipt.results.some((r) => r.outcome === "approved")
          ? "Approved on GitHub. " + message
          : message;
        j.finish(
          receipt,
          status,
          unconfirmed
            ? "unknown"
            : receipt.state === "partial"
              ? "partial"
              : status === 409
                ? "stale_target"
                : "invalid_operation",
        );
      } finally {
        this.view.store.refresh(p);
      }
      return this.lookup(commandId);
    });
    this.inFlight.add(task);
    void task.finally(() => this.inFlight.delete(task)).catch(() => {});
    return Promise.race([
      task,
      new Promise<ReturnType<Commands["lookup"]>>((resolve) =>
        setTimeout(
          () =>
            resolve({
              status: 202,
              data: {
                hostId,
                commandId,
                state: "pending",
                summary: "Accepted",
                results: [],
                warnings: [],
              },
            }),
          8000,
        ).unref(),
      ),
    ]);
  }
  evaluateEditPush(id: string) {
    const v = this.view,
      j = v.journal;
    if (!v.active || v.reviewSession || !v.tasks) return;
    const tasks = v.tasks;
    const task = withIssueControl("workgraphd", TASKS, async () => {
      const ready = tasks.pendingEditPush(id);
      if (
        !ready ||
        ready.receipt.hostId !== v.hostId ||
        !j.beginPush(ready.receipt)
      )
        return;
      const r = ready.receipt;
      let external = false;
      try {
        await tasks.pushEdit(ready.target, r, () => {
          external = true;
        });
        r.state = "applied";
        j.finish(r);
      } catch (e) {
        r.state = external ? "unknown" : "rejected";
        r.summary =
          e instanceof HttpError
            ? clean(e.message)
            : "Cannot confirm delivery. Inspect the PR and receipt.";
        j.finish(r, 409, external ? "unknown" : "push_failed");
      }
      j.change({ topic: "work", projectId: TASKS });
    });
    this.inFlight.add(task);
    void task
      .finally(() => this.inFlight.delete(task))
      .catch(() => {
        j.degraded = true;
      });
  }
  // Triggered by the same store refresh that observes a completed review.
  // The original command receipt is the only authority to publish.
  evaluatePushes(p: string) {
    const v = this.view,
      j = v.journal;
    if (!v.active || v.reviewSession) return;
    for (const i of v.store.issuesCached(p)) {
      if (!i.metadata.workgraphd_push_request || !waitingForDelivery(i))
        continue;
      const grant = pushReceipt(v, p, i);
      if (!grant || grant.state !== "applied" || grant.pushTarget?.commit)
        continue;
      const task = withIssueControl("workgraphd", p, async () => {
        const cwd = v.entry(p).path,
          id = i.id;
        await withIssueControl(cwd, id, async () => {
          const guard = () => {
            const issue = v.raw(p, id);
            if (
              v.project(p).stale ||
              !waitingForDelivery(issue) ||
              pushReceipt(v, p, issue)?.commandId !== grant.commandId
            )
              conflict("The work changed before delivery. Nothing was pushed.");
            return issue;
          };
          const r = pushReceipt(v, p, v.raw(p, id));
          if (
            !r ||
            r.commandId !== grant.commandId ||
            r.state !== "applied" ||
            !j.beginPush(r)
          )
            return;
          let external = false;
          try {
            if (j.unknown().some((u) => u.scope === hash(p, id)))
              conflict("Reconcile an earlier uncertain effect first.");
            await pushVerified(v, r, r.pushTarget!, guard, () => {
              external = true;
            });
            r.state = "applied";
            j.finish(r);
          } catch (e) {
            r.state = external ? "unknown" : "rejected";
            r.summary =
              e instanceof HttpError
                ? clean(e.message)
                : "Cannot confirm delivery. Check the PR and command receipt.";
            j.finish(r, 409, r.state === "unknown" ? "unknown" : "push_failed");
          } finally {
            v.store.refresh(p);
          }
        });
      });
      this.inFlight.add(task);
      void task
        .finally(() => this.inFlight.delete(task))
        .catch(() => {
          j.degraded = true;
        });
    }
  }
  private async perform(
    a: Action,
    p: string,
    r: Receipt,
    external: (pending?: boolean) => void,
    verify?: () => void,
  ): Promise<void> {
    const v = this.view,
      entry = v.entry(p),
      cwd = entry.path,
      k = a.kind;
    const { runs, ingest, triage, step, reviewer } = this.deps;
    if (a.target && p !== a.target.projectId) conflict();
    v.store.refresh(p);
    const project = v.project(p);
    if (project.stale) throw new HttpError(503, "Store unavailable");
    const result = (outcome: string, issueId?: string) =>
      r.results.push({ projectId: p, issueId, outcome });
    const saved = v.registry.getCheck(p);
    if (k === "create") {
      const request = a.description!.trim(),
        title = issueTitle(undefined, request);
      if (!title) throw new HttpError(400, "Empty description");
      const check = await checkForReady(
        entry,
        saved,
        null,
        undefined,
        "create",
      );
      const issueContext = await githubIssueContext(request, cwd);
      const description = issueContext
        ? request + "\n\n" + issueContext
        : request;
      const chance = (
        await triage.chances([
          { key: "new", repo: entry.name, title, description },
        ])
      ).get("new");
      verify?.();
      const issue = createStarted(
        cwd,
        {
          title,
          description,
          priority: a.priority,
          metadata: {
            ...triageMarks(chance),
            ...check,
            workgraphd_command: r.commandId,
          },
        },
        !skipsPlan(chance),
      );
      result("ready", issue.id);
      return;
    }
    if (k === "import") {
      const res = await runImport(entry, a.urls!, ingest, undefined, {
        force: a.force,
        instructions: a.instructions,
      });
      r.warnings.push(...res.notes.map((t) => clean(t)));
      for (const i of res.created) {
        const started = res.started.includes(i.id);
        r.results.push({
          projectId: p,
          issueId: i.id,
          outcome: started
            ? "instructions-saved"
            : isReviewQueue(i)
              ? "review-only"
              : "ready",
          started,
          sourceRef: String(i.metadata.pwui_source_ref),
        });
        if (a.instructions && isReviewQueue(i) && !started) r.state = "partial";
      }
      for (const x of res.existing)
        r.results.push({
          projectId: p,
          issueId: x.id,
          outcome: "existing",
          sourceRef: x.ref,
        });
      return;
    }
    if (k.endsWith("-coordinator")) {
      if (a.version !== project.version) conflict();
      const control = await (k === "start-coordinator"
        ? runs.launch(p)
        : runs.stop(p));
      result(control.state);
      if (control.state === "failed-to-start") {
        r.state = "partial";
        r.warnings.push(clean(control.error || "Failed to launch"));
      }
      return;
    }
    const guard = () => {
      const t = a.target!,
        issue = v.raw(p, t.issueId),
        card = v.card(p, issue);
      if (card.target.version !== t.version || !card.actions.includes(k))
        conflict();
      if (k === "answer" && card.attention?.decisionId !== a.decisionId)
        conflict("Decision changed");
      return issue;
    };
    if (
      !v.reviewSession &&
      a.target &&
      (k === "follow-up" || k === "review-again") &&
      latestReviewIntent(a.instructions)
    ) {
      const issue = v.raw(p, a.target.issueId);
      const pr = issuePullRequest(issue);
      if (pr && isReviewQueue(issue) && !issue.metadata.workgraph_followup_at) {
        const headSha = await latestReviewHead(cwd, pr.url, a.instructions);
        return this.perform(
          {
            kind: "review-again",
            projectId: p,
            target: a.target,
            url: pr.url,
            headSha,
          },
          p,
          r,
          external,
          verify,
        );
      }
    }
    if (k === "review" || k === "review-again") {
      const found = await v.targets({ url: a.url, projectId: p });
      const match = found[0];
      if (found.length !== 1 || !match || match.headSha !== a.headSha)
        conflict("PR head changed or target ambiguous");
      const existing = "target" in match ? (match.target as Target) : undefined;
      if (
        (a.target && hash(a.target) !== hash(existing)) ||
        (k === "review-again" && !a.target)
      )
        conflict();
      let id = existing?.issueId;
      if (!id) {
        const res = await runImport(entry, [a.url!], ingest);
        id = res.created[0]?.id ?? res.existing[0]?.id;
        if (!id) conflict("Could not match the PR");
        if (res.created.length) result("imported", id);
      }
      const issue = v.raw(p, id);
      if (
        !isReviewQueue(issue) ||
        issue.metadata.workgraph_followup_at ||
        issuePullRequest(issue)?.url.toLowerCase() !== a.url!.toLowerCase()
      )
        conflict("This PR already belongs to ordinary work");
      if (
        a.instructions &&
        (reviewInFlight(issue) ||
          issue.metadata.workgraphd_review_head !== a.headSha)
      )
        conflict(
          "Review changed. Check the current findings before sending feedback.",
        );
      if (
        reviewInFlight(issue) ||
        (k === "review" &&
          reviewState(issue) &&
          issue.metadata.workgraphd_review_head === a.headSha)
      ) {
        result("review-" + reviewState(issue), id);
        return;
      }
      const target = id;
      atomic(cwd, () => {
        const latest = a.target ? guard() : v.raw(p, target);
        if (!v.card(p, latest).actions.includes(k)) conflict();
        const previous = a.instructions ? latestReviewNote(cwd, target) : null;
        reviewer.request({
          project: entry,
          issueId: target,
          prUrl: a.url!,
          headSha: a.headSha,
          feedback: a.instructions,
          previousFindings:
            previous?.kind === "result" ? previous.findings : undefined,
          step: step(),
        });
      });
      result("review-queued", id);
      return;
    }
    const id = a.target!.issueId;
    await withIssueControl(cwd, id, async () => {
      const issue = guard();
      const cancel = (req: Parameters<RunManager["haltIssue"]>[1]) =>
        runs.haltIssue(p, req);
      if (k === "answer" || k === "follow-up") {
        if (
          a.pushReviewedHead &&
          (reviewState(issue) !== "done" ||
            issue.metadata.workgraphd_review_head !== a.pushReviewedHead)
        )
          conflict("Review changed. Inspect the new PR head before editing.");
        const instruction = a.pushReviewedHead
          ? "fix"
          : pushRequest(a.instructions);
        if (
          k === "follow-up" &&
          /^(?:cancel (?:the )?push|do not push|don't push|keep (?:it )?local)[.!]?$/i.test(
            a.instructions!.trim(),
          ) &&
          pushReceipt(v, p, issue)
        ) {
          atomic(cwd, () => {
            guard();
            patchIssue(
              cwd,
              id,
              { metadata: { workgraphd_push_request: "" } },
              uiActor(),
            );
          });
          result("push-cancelled", id);
          r.summary = "Push canceled. Work stays local.";
          return;
        }
        const pin = instruction ? await pushTarget(v, p, issue) : undefined;
        if (pin) {
          if (a.pushReviewedHead && pin.headSha !== a.pushReviewedHead)
            conflict("The reviewed PR changed. Nothing started.");
          guard();
          if (instruction === "push" && waitingForDelivery(issue)) {
            await pushVerified(v, r, pin, guard, external);
            return;
          }
          if (instruction === "push" && k === "follow-up") {
            if (
              issue.metadata.workgraph_delivery !== "manual" ||
              issue.status === "closed" ||
              issue.status === "blocked" ||
              issue.metadata.workgraph_halted
            )
              conflict(
                "No verified change or active implementation for this existing branch. Use fix and push to start work.",
              );
            atomic(cwd, () => {
              guard();
              patchIssue(
                cwd,
                id,
                { metadata: { workgraphd_push_request: r.commandId } },
                uiActor(),
              );
            });
            queuePush(issue, r, pin);
            return;
          }
        }
        const check = await checkForReady(
          entry,
          saved,
          issue,
          undefined,
          "follow-up",
        );
        const follow = await followUpIssue(
          cwd,
          id,
          a.instructions!,
          cancel,
          a.decisionId,
          {
            ...check,
            workgraphd_command: r.commandId,
            ...(pin ? { workgraphd_push_request: r.commandId } : {}),
          },
          guard,
        );
        if (pin) queuePush(follow.issue, r, pin);
        result("ready", id);
        return;
      }
      if (k === "resume") {
        const check = await checkForReady(
          entry,
          saved,
          issue,
          undefined,
          "approve",
        );
        atomic(cwd, () => {
          guard();
          approveSync(
            cwd,
            id,
            { acceptanceCriteria: a.acceptanceCriteria },
            { ...check, workgraphd_command: r.commandId },
          );
        });
        result("ready", id);
        return;
      }
      if (k === "halt" || k === "delete") {
        const h = await haltIssue(cwd, id, cancel, guard);
        result("halted", id);
        if (h.warning) {
          r.state = "partial";
          r.warnings.push(clean(h.warning));
          r.summary = "Halt unconfirmed. No further change made.";
          return;
        }
        if (k === "delete")
          atomic(cwd, () => {
            const after = v.raw(p, id);
            if (
              after.lease?.holder ||
              after.metadata.lease_epoch !== h.issue.metadata.lease_epoch ||
              after.phase !== "draft" ||
              after.metadata.workgraph_halt_unconfirmed
            )
              conflict();
            deleteIssue(cwd, id);
            result("deleted", id);
          });
        return;
      }
      if (k === "deliver") {
        const published = await publish(
          a as unknown as Deliver,
          () => {
            guard();
            return v.deliverySource(p, id);
          },
          external,
        );
        atomic(cwd, () => {
          guard();
          patchIssue(
            cwd,
            id,
            {
              metadata: {
                workgraph_delivery: "published",
                workgraphd_delivery_url: published.url,
                workgraphd_delivery_commit: published.commit,
                workgraphd_command: r.commandId,
              },
            },
            uiActor(),
          );
        });
        r.summary = published.url;
        result("pr-created", id);
        return;
      }
      if (k === "merge") {
        const url = issuePullRequest(issue)?.url;
        if (
          !url ||
          (v.reviewSession && url !== v.reviewSession.url) ||
          issue.metadata.workgraphd_review_head !== a.headSha ||
          (await headFor(cwd, url)) !== a.headSha
        )
          conflict("Review a current PR head before merging");
        guard();
        const hooks = {
          beforeWrite: () => {
            guard();
            external();
          },
          onApproved: () => {
            result("approved", id);
            external(false);
          },
        };
        v.journal.pinMerge(r, {
          projectId: p,
          issueId: id,
          url,
          headSha: a.headSha!,
        });
        const outcome = await mergeGithubPullRequest(
          cwd,
          url,
          a.headSha,
          v.reviewSession ? hooks : undefined,
          hooks,
        ).catch((error) => {
          if (
            error instanceof HttpError &&
            /is not mergeable: the base branch policy prohibits the merge\.?$/i.test(
              error.message,
            )
          )
            external(false);
          throw error;
        });
        const status = await fetchGithubPullRequest(cwd, url);
        await v.cache.save([status]);
        v.store.pullRequestsChanged(p);
        const state = status.state === "MERGED" ? "merged" : "merge-requested";
        addComment(
          cwd,
          id,
          "pwui-review merged " +
            JSON.stringify({
              ...outcome,
              state,
              prUrl: url,
              headSha: a.headSha,
            }),
          uiActor(),
        );
        result(state, id);
        return;
      }
      atomic(cwd, () => {
        guard();
        if (k === "close") {
          if (waitingForDelivery(issue) || issue.phase !== "accepted") {
            // Only a completed manual result or an idle stopped issue has
            // this action. Keep the original phase, proof and workspace.
            patchIssue(
              cwd,
              id,
              {
                ...(issue.status === "closed"
                  ? {}
                  : { fields: { status: "closed" } }),
                metadata: {
                  workgraph_delivery: "kept",
                  workgraphd_command: r.commandId,
                  ...(issue.metadata.workgraph_halted
                    ? { workgraph_halted: false }
                    : {}),
                  ...(issue.metadata.workgraphd_push_request
                    ? { workgraphd_push_request: "" }
                    : {}),
                },
              },
              uiActor(),
            );
            result("archived", id);
            return;
          }
          patchIssue(
            cwd,
            id,
            {
              metadata: { workgraphd_command: r.commandId },
              fields: { status: "closed" },
            },
            uiActor(),
          );
          result("closed", id);
          return;
        }
        if (!["approve-plan", "reject-plan"].includes(k))
          throw new HttpError(422, "Unsupported operation");
        if (
          k === "reject-plan" &&
          /^(?:approve(?:d| (?:the |this )?plan)?|(?:plan )?looks good(?:, go for it)?|yes|lgtm|go for it)[.!]*$/i.test(
            a.feedback?.trim() ?? "",
          )
        )
          conflict(
            "This field rejects the plan. Use Approve plan to proceed. No new planning run was started.",
          );
        const plan = planAt(cwd, id);
        if (!plan || plan.id !== a.planId) conflict("Plan changed");
        const { event, to, fields } = reviewPlan({
          id,
          phase: issue.phase,
          decision: k === "approve-plan" ? "approve" : "reject",
          feedback: a.feedback,
          readable: plan.valid,
        });
        patchIssue(
          cwd,
          id,
          {
            metadata: {
              workgraph_phase: to,
              ...fields,
              workgraphd_command: r.commandId,
            },
          },
          uiActor(),
        );
        addComment(
          cwd,
          id,
          "workgraph-lease " +
            event +
            " " +
            JSON.stringify({
              feedback: a.feedback || null,
              planId: a.planId,
              commandId: r.commandId,
            }),
          uiActor(),
        );
        result(event, id);
      });
    });
  }
}
