/**
 * External-source ingestion: turn a Linear/GitHub/Slack link into issues in
 * the repo's work store.
 *
 * It imports when it is ASKED to — by a human pasting a link, or by an outside
 * tool calling the same endpoint — and at no other time. Nothing in this
 * server watches a source for new work, and nothing keeps a list of what was
 * imported before. What has been imported is whatever the repo's store says:
 * every card carries the ref it came from (SOURCE_REF_KEY), so asking again
 * for a link that still has a card is a skip, and asking for one whose card
 * was deleted creates it again. Deciding WHEN to import, and remembering what
 * was thrown away on purpose, belongs to whoever is asking.
 *
 * An imported issue starts as soon as it lands. There is no draft step on
 * this board: asking for a link to be imported is asking for the work, so the
 * issue is created ready (server/workgraph.ts createStarted), with the
 * `pwui_*` metadata that says where it came from. Nothing rewrites it first:
 * like all work here, its run begins with a plan.
 *
 * A pull request is different: it is someone else's finished work, so it
 * becomes a review card, a plain row the coordinator never dispatches. The
 * one exception is asked for in so many words: a request that carries
 * `instructions` is a human saying what to do with the pull requests it
 * names, so those cards are sent the instructions as a follow-up and run as
 * ordinary work, where the board shows every step. Without that, whoever
 * asked would have to do the work somewhere this board cannot see.
 */
import { atomic, initWorkspace } from "./store.ts";
import {
  REVIEW_QUEUE_KEY,
  SOURCE_KEY,
  SOURCE_REF_KEY,
  SOURCE_URL_KEY,
} from "../shared/source.ts";
import type {
  ImportResult,
  ImportSource,
  Issue,
  RiskTier,
} from "../shared/types.ts";
import {
  createIssue,
  listIssues,
  patchIssue,
  type MetadataValue,
} from "./store.ts";
import {
  describeGithubUrl,
  fetchGithubUrlItems,
  parseGithubUrl,
} from "./github.ts";
import {
  describeLinearUrl,
  fetchLinearItems,
  parseLinearUrl,
} from "./linear.ts";
import { normalizeIssue } from "./normalize.ts";
import type { RegistryEntry } from "./registry.ts";
import {
  describeSlackUrl,
  fetchSlackItems,
  parseSlackUrl,
  slackThreadRef,
} from "./slack.ts";
import { skipsPlan, triageMarks, type Triage } from "./triage.ts";
import { createStarted, HttpError, uiActor } from "./workgraph.ts";

/** One unit of importable work, whatever the source. */
export interface SourceItem {
  source: ImportSource;
  /** Stable dedup ref: "linear:ENG-123", "github:owner/repo#12",
   * "github-pr:owner/repo#7", "slack:C0123/p1712345678901234". */
  ref: string;
  url: string;
  title: string;
  /** Source body/thread text; null when the source could not be read
   * (no API token) and the link is all we have. */
  body: string | null;
  /** Reviewing column, never run as work — GitHub PRs waiting on a reviewer. */
  reviewQueue?: boolean;
}

/** Other source adapters bound descriptions. Slack imports explicitly
 * request the complete discussion. */
export const MAX_BODY_CHARS = 10_000;

export interface IngestDeps {
  /** ProjectStore's re-read, so the board hears about new cards at once. */
  store: { refresh(projectId: string): void };
  /** The check to write on an issue that starts in this repo at this risk
   * tier (server/projectCheck.ts). It throws when work at that tier could
   * not pass here, and then nothing is imported. Absent means no check is
   * written, which leaves the repo's own settings to supply one. */
  check?: (
    entry: RegistryEntry,
    riskTier: RiskTier | undefined,
  ) => Promise<Record<string, MetadataValue>>;
  /** Says which imported issues are low priority and can skip their plan
   * (server/triage.ts). Absent means every issue is planned. */
  triage?: Triage;
  /** Send a card follow-up instructions, exactly as the card's own Follow up
   * does (server/issueControl.ts). Absent means instructions cannot be
   * carried out here, which is said in the result instead of ignored. */
  followUp?: (
    entry: RegistryEntry,
    issueId: string,
    instructions: string,
  ) => Promise<void>;
}

export interface IngestOutcome {
  created: Issue[];
  skipped: string[];
  existing: { ref: string; id: string }[];
  started: string[];
  /** What did not go as asked, in words for a person. */
  notes: string[];
}

export interface IngestOptions {
  /**
   * Create a card even for a ref that already has an issue in this repo.
   *
   * Only ever set by an explicit "import it again anyway". The default has to
   * stay a skip, because the caller is as likely to be a script repeating
   * itself as a human — and a second card for the same link is never what a
   * repeat means.
   */
  force?: boolean;
  /**
   * What to do with the pull requests in this request, in the asker's own
   * words. Each new pull request card gets them as a follow-up and runs as
   * work, instead of waiting for a review. A link that already has a card is
   * still skipped: sending a request twice must not restart a run.
   */
  instructions?: string;
}

/**
 * The source refs that already have an issue in this repo, open or closed.
 * Closed counts: work that was finished is not asked for again just because
 * its link came by a second time.
 */
function refsInStore(repoPath: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const issue of listIssues(repoPath) ?? []) {
    const ref = issue.metadata[SOURCE_REF_KEY];
    if (typeof ref === "string" && ref && !refs.has(ref)) {
      refs.set(ref, issue.id);
    }
    // Older imports keyed replies by their own timestamp. Recognize the
    // parent in the saved URL without migrating existing issue history.
    const url = issue.metadata[SOURCE_URL_KEY];
    if (issue.metadata[SOURCE_KEY] === "slack" && typeof url === "string") {
      const link = parseSlackUrl(url);
      if (link && !refs.has(slackThreadRef(link)))
        refs.set(slackThreadRef(link), issue.id);
    }
  }
  return refs;
}

function cardDescription(item: SourceItem): string {
  const header = `Imported from ${item.url}`;
  const body = item.body?.trim();
  if (!body) return header;
  const bounded =
    item.source !== "slack" && body.length > MAX_BODY_CHARS
      ? `${body.slice(0, MAX_BODY_CHARS)}\n\n[truncated at ${MAX_BODY_CHARS} characters — full content at the link above]`
      : body;
  return `${header}\n\n${bounded}`;
}

/**
 * Create one card per item that has no issue in this repo yet, with where it
 * came from. An issue is created ready and starts; a pull request becomes a
 * review card.
 */
export async function ingestItems(
  entry: RegistryEntry,
  items: SourceItem[],
  deps: IngestDeps,
  opts: IngestOptions = {},
): Promise<IngestOutcome> {
  // Read at the moment of asking: the store is the only record there is, and
  // a coordinator or another caller may have written to it since last time.
  const present = refsInStore(entry.path);

  const actor = uiActor();
  const created: Issue[] = [];
  const skipped: string[] = [];
  const existing: { ref: string; id: string }[] = [];
  /** How many issues this import started. */
  let issues = 0;
  // Asked once, and before anything is created: a repo where this work could
  // not pass refuses the whole import, instead of starting runs that can
  // only escalate.
  const starting = items.some(
    (item) => !item.reviewQueue && (opts.force || !present.has(item.ref)),
  );
  const check =
    starting && deps.check ? await deps.check(entry, undefined) : {};
  // One triage session for the whole import, and only for what is about to
  // be created.
  const chances =
    starting && deps.triage
      ? await deps.triage.chances(
          items
            .filter(
              (item) =>
                !item.reviewQueue && (opts.force || !present.has(item.ref)),
            )
            .map((item) => ({
              key: item.ref,
              repo: entry.name,
              title: item.title,
              description: item.body,
            })),
        )
      : new Map<string, number>();
  const instructions = opts.instructions?.trim() || undefined;
  const followUp = instructions ? deps.followUp : undefined;
  /** New pull request cards that are to run on the instructions. */
  const toStart: string[] = [];

  if (items.length) {
    initWorkspace(entry.path);
    atomic(entry.path, () => {
      const present = refsInStore(entry.path);
      const batch = new Set<string>();
      for (const item of items) {
        if (batch.has(item.ref) && opts.force) continue;
        batch.add(item.ref);
        const had = present.get(item.ref);
        if (!opts.force && had !== undefined) {
          skipped.push(item.ref);
          if (!existing.some((one) => one.ref === item.ref)) {
            existing.push({ ref: item.ref, id: had });
          }
          continue;
        }
        const metadata: Record<string, MetadataValue> = {
          [SOURCE_KEY]: item.source,
          [SOURCE_REF_KEY]: item.ref,
          [SOURCE_URL_KEY]: item.url,
        };
        if (item.reviewQueue) metadata[REVIEW_QUEUE_KEY] = "1";
        // Stamped in the same insert as the card: a card that is about to be
        // given instructions must never be, even for a moment, a plain review
        // card that the board would start reviewing on its own.
        if (item.reviewQueue && followUp) {
          metadata.workgraph_followup_at = new Date().toISOString();
        }
        // One insert: the card never exists without its provenance, so nothing
        // can observe an imported issue it cannot trace back to its source. For
        // an issue the same insert makes it ready, so it never waits unapproved.
        const input = { title: item.title, description: cardDescription(item) };
        const issue = item.reviewQueue
          ? normalizeIssue(
              createIssue(entry.path, { ...input, metadata }, actor),
            )
          : createStarted(
              entry.path,
              {
                ...input,
                metadata: {
                  ...metadata,
                  ...triageMarks(chances.get(item.ref)),
                  ...check,
                },
              },
              !skipsPlan(chances.get(item.ref)),
            );
        created.push(issue);
        // One link listed twice in a single request is still one piece of work.
        present.set(item.ref, issue.id);
        if (!item.reviewQueue) issues += 1;
        else if (followUp) toStart.push(issue.id);
      }
    });
  }
  const notes: string[] = [];
  const started: string[] = [];
  for (const id of toStart) {
    try {
      await followUp!(entry, id, instructions!);
      started.push(id);
    } catch (e) {
      // The card stays, as the plain review card it would have been.
      try {
        patchIssue(entry.path, id, { unset: ["workgraph_followup_at"] }, actor);
      } catch {
        // Nothing more to undo; the note below is what the asker needs.
      }
      notes.push(
        `Could not start ${id} on the instructions: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  if (instructions) {
    if (!deps.followUp) {
      notes.push(
        "The instructions were not used: this server cannot start work from an import",
      );
    }
    if (issues > 0) {
      notes.push(
        "The instructions went to the pull request cards only. The imported issues run on their own text",
      );
    }
    if (existing.length > 0) {
      notes.push(
        "Links that already had a card were not given the instructions. Send those cards a follow-up instead",
      );
    }
  }

  if (created.length > 0) deps.store.refresh(entry.id);

  return { created, skipped, existing, started, notes };
}

/** Env seam so tests can supply credentials without mutating process.env. */
export interface ImportEnv {
  linearApiKey: string | null;
}

export function importEnvFromProcess(): ImportEnv {
  const env = process.env;
  return {
    linearApiKey: env.LINEAR_API_KEY?.trim() || null,
  };
}

/** Links one request may carry. A batch exists so that bringing in a repo's
 * worth of issues is one request that lands whole, not one per issue. */
export const MAX_IMPORT_URLS = 100;
/** Links being resolved at once — each GitHub link is a `gh` process. */
const RESOLVE_CONCURRENCY = 4;

/**
 * The links in an import request body: `url` for one, `urls` for several.
 * Trimmed and de-duplicated, order kept.
 */
export function importUrlsFrom(input: Record<string, unknown>): string[] {
  const { url, urls } = input;
  if (url !== undefined && urls !== undefined) {
    throw new HttpError(400, "Send url or urls, not both");
  }
  if (urls === undefined) {
    if (typeof url !== "string" || url.trim() === "") {
      throw new HttpError(400, "A URL is required");
    }
    return [url.trim()];
  }
  if (
    !Array.isArray(urls) ||
    urls.length === 0 ||
    urls.some((link) => typeof link !== "string" || link.trim() === "")
  ) {
    throw new HttpError(400, "urls must be a non-empty list of links");
  }
  const unique = [...new Set((urls as string[]).map((link) => link.trim()))];
  if (unique.length > MAX_IMPORT_URLS) {
    throw new HttpError(
      400,
      `At most ${MAX_IMPORT_URLS} links per request — send the rest in another`,
    );
  }
  return unique;
}

/** What one link turned out to be. */
interface ResolvedUrl {
  source: ImportSource;
  items: SourceItem[];
  notes: string[];
}

/**
 * Classify one URL and resolve it to items (one per Linear issue in a list
 * URL). Creates nothing. Unusable URLs are a 400; a Linear issue without credentials
 * retains its link. A Slack import needs a readable message before work can start.
 */
async function resolveUrl(
  entry: RegistryEntry,
  url: string,
  env: ImportEnv,
): Promise<ResolvedUrl> {
  const linear = parseLinearUrl(url);
  if (linear) {
    if (!env.linearApiKey) {
      if (linear.kind === "list") {
        throw new HttpError(
          400,
          "Expanding a Linear list URL needs LINEAR_API_KEY in the server's environment",
        );
      }
      return {
        source: "linear",
        items: [
          {
            source: "linear",
            ref: `linear:${linear.key}`,
            url,
            title: `${linear.key} (Linear import)`,
            body: null,
          },
        ],
        notes: [
          "LINEAR_API_KEY not set — imported the link only; the run has to read the issue from its URL",
        ],
      };
    }
    const items = await fetchLinearItems(linear, env.linearApiKey);
    return {
      source: "linear",
      items,
      notes:
        items.length === 0 ? ["Linear returned no issues for this URL"] : [],
    };
  }

  // A single issue/PR link.
  const github = parseGithubUrl(url);
  if (github) {
    return {
      source: "github",
      items: await fetchGithubUrlItems(github, entry.path),
      notes: [],
    };
  }

  const slack = parseSlackUrl(url);
  if (slack) {
    return {
      source: "slack",
      items: await fetchSlackItems(slack),
      notes: [],
    };
  }

  // Nothing claimed the URL. Before falling back to "not a URL we know" — a
  // claim that reads as false when the host plainly IS linear.app — ask each
  // adapter whether the host was theirs and the PATH was the problem. A URL
  // has one host, so at most one of these answers.
  const reason =
    describeLinearUrl(url) ?? describeGithubUrl(url) ?? describeSlackUrl(url);
  throw new HttpError(
    400,
    reason ??
      "Not a Linear, GitHub, or Slack URL — paste an issue, PR, project, or message link",
  );
}

/** Resolve every link, a few at a time, in the order given. The first failure
 * stops the rest; in a batch it is reported with the link it belongs to. */
async function resolveAll(
  entry: RegistryEntry,
  urls: readonly string[],
  env: ImportEnv,
): Promise<ResolvedUrl[]> {
  const resolved = new Array<ResolvedUrl>(urls.length);
  let cursor = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && cursor < urls.length) {
      const index = cursor++;
      const url = urls[index]!;
      try {
        resolved[index] = await resolveUrl(entry, url, env);
      } catch (e) {
        failed = true;
        if (urls.length > 1 && e instanceof HttpError) {
          throw new HttpError(e.status, `${url}: ${e.message}`);
        }
        throw e;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(RESOLVE_CONCURRENCY, urls.length) }, worker),
  );
  return resolved;
}

/**
 * The POST /api/projects/:id/import path: resolve the link — or links — and
 * import them together, then describe what happened.
 *
 * Every link is resolved BEFORE anything is created, so a request either lands
 * whole or changes nothing, and a caller whose request failed can simply send
 * it again.
 */
export async function runImport(
  entry: RegistryEntry,
  url: string | readonly string[],
  deps: IngestDeps,
  env: ImportEnv = importEnvFromProcess(),
  opts: IngestOptions = {},
): Promise<ImportResult> {
  const urls = typeof url === "string" ? [url] : [...url];
  if (urls.length === 0) throw new HttpError(400, "A URL is required");

  const notes: string[] = [];
  if (opts.force) {
    notes.push(
      "Re-imported on request — links that already had a card were not skipped",
    );
  }

  const resolved = await resolveAll(entry, urls, env);
  for (const { notes: found } of resolved) {
    for (const note of found) if (!notes.includes(note)) notes.push(note);
  }
  const { notes: ingestNotes, ...outcome } = await ingestItems(
    entry,
    resolved.flatMap((one) => one.items),
    deps,
    opts,
  );
  for (const note of ingestNotes) if (!notes.includes(note)) notes.push(note);
  return { source: resolved[0]!.source, notes, ...outcome };
}
