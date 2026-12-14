/**
 * Linear adapter: turn a pasted linear.app URL into importable work.
 *
 * Two shapes of URL matter, and they cost very different things to resolve:
 *  - a single issue link is one GraphQL round trip;
 *  - a project link is TWO (slugId -> project id, then the issue page), because
 *    the URL carries a slug, and Linear's issue filter wants the project's id.
 *
 * Parsing NEVER throws. A pasted URL is user input arriving on an HTTP path;
 * anything unrecognized answers `null` and the caller turns that into a 400
 * naming both supported sources. The one deliberately lopsided case is the
 * `?filter=` parameter: an undecodable filter degrades to "no filter" (import
 * the whole project) rather than failing the parse, because the alternative is
 * refusing a link that is plainly a valid Linear project.
 *
 * ---------------------------------------------------------------------------
 * API NOTES — https://api.linear.app/graphql
 *
 * Authorization    Personal API keys go in `authorization` BARE, with NO
 *                  "Bearer " prefix. OAuth access tokens are the ones that take
 *                  the prefix. Sending a personal key as a Bearer token fails
 *                  authentication, which surfaces as a GraphQL error, not a 401.
 * issue(id:)       Accepts the human identifier ("ENG-123") as well as the UUID,
 *                  which is why the single-issue path never needs a lookup.
 * projects(filter:) `slugId` is the LAST hyphen-separated segment of the slug in
 *                  the URL, not the whole slug: the words in front are the
 *                  project name at the time the link was copied and drift.
 * errors           A GraphQL failure is HTTP 200 with an `errors` array. Only
 *                  transport failures are non-2xx, so both are checked.
 * ---------------------------------------------------------------------------
 */
import type { SourceItem } from "./imports.ts";
import { HttpError } from "./workgraph.ts";

export type LinearRef =
  | { kind: "issue"; org: string; key: string }
  | {
      kind: "list";
      org: string;
      projectSlugId: string;
      /** Decoded IssueFilter from `?filter=`; null = the whole project. */
      filter: unknown | null;
    };

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

/** Issue identifiers are `TEAM-123`; the team key is alphanumeric, no dashes. */
const ISSUE_KEY = /^[A-Za-z0-9]+-\d+$/;

/** One page of issues per project link. A draft is a pointer, not a mirror. */
const ISSUE_PAGE_SIZE = 100;

/**
 * Parse a linear.app URL into something fetchable, or null when it is not one
 * we can import. Tolerates trailing slashes, query strings, and fragments.
 *
 * Accepted:
 *   /<org>/issue/<KEY-123>[/<title-slug>]
 *   /<org>/project/<name-with-slugid>[/issues][?filter=<base64>]
 *
 * Everything else — team views, inbox, search, cycles, a non-linear.app host —
 * is null. Those are views, not units of work, and guessing at them would
 * import the wrong issues.
 */
export function parseLinearUrl(url: string): LinearRef | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.hostname.toLowerCase() !== "linear.app") return null;

  // Filtering empties collapses "//", a leading slash, and a trailing one.
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  const org = segments[0];
  const kind = segments[1];
  if (!org || !kind) return null;

  if (kind === "issue") {
    const key = segments[2];
    if (!key || !ISSUE_KEY.test(key)) return null;
    return { kind: "issue", org, key: key.toUpperCase() };
  }

  if (kind === "project") {
    const slug = segments[2];
    if (!slug) return null;
    // Only the project itself and its issue tab; a link to some other tab is
    // still a view, and its contents are not what the tab implies.
    if (
      segments.length > 3 &&
      !(segments.length === 4 && segments[3] === "issues")
    ) {
      return null;
    }
    const projectSlugId = slug.split("-").pop()?.toLowerCase();
    if (!projectSlugId) return null;
    return {
      kind: "list",
      org,
      projectSlugId,
      filter: decodeFilter(parsed.searchParams.get("filter")),
    };
  }

  return null;
}

/** The Linear sections a human actually pastes, and what each one really is.
 * Anything not named here falls through to the generic reason — this list
 * exists to be recognizable, not exhaustive. */
const LINEAR_SECTIONS: Record<string, string> = {
  settings: "a Linear settings page",
  inbox: "your Linear inbox",
  search: "a Linear search",
  view: "a custom view",
  team: "a team view",
  cycle: "a cycle",
  roadmap: "a roadmap",
  initiative: "an initiative",
  document: "a Linear document",
};

/**
 * Why a linear.app URL cannot be imported, or null when the URL is not
 * Linear's at all.
 *
 * Only ever consulted after `parseLinearUrl` has already returned null, so a
 * non-null answer here always describes a real dead end. It exists because
 * "not a Linear URL" is a lie when the host plainly is linear.app, and the
 * human's next move depends on knowing WHICH part of the link was wrong.
 */
export function describeLinearUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.hostname.toLowerCase().replace(/^www\./, "") !== "linear.app") {
    return null;
  }

  const shapes =
    "paste an issue link (/issue/ENG-123) or a project link (/project/…)";
  if (parsed.protocol !== "https:") {
    return `Linear links must be https — ${shapes}`;
  }

  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  const [org, kind, third] = segments;
  if (!org) return `That is the linear.app home page — ${shapes}`;
  // Linear puts a few sections above the org slug (/settings/...), so check
  // both positions rather than assuming the org always comes first.
  const section = LINEAR_SECTIONS[org] ?? (kind ? LINEAR_SECTIONS[kind] : null);
  if (section) return `That is ${section}, not a unit of work — ${shapes}`;
  if (!kind) return `That is a Linear workspace link — ${shapes}`;

  if (kind === "issue") {
    return third
      ? `"${third}" is not a Linear issue identifier — those look like ENG-123`
      : `That issue link is missing its identifier — it should look like /${org}/issue/ENG-123`;
  }

  if (kind === "project") {
    if (!third) {
      return `That project link is missing its slug — copy the link from the project's own page`;
    }
    // parseLinearUrl accepts the project page and its Issues tab; every other
    // tab is a view whose contents are not what the tab name implies.
    return (
      `Only a project's main page and its Issues tab can be imported, not its ` +
      `${segments[3] ?? "other"} tab — drop everything after the project slug`
    );
  }

  return `That is a Linear link, but not an issue or project — ${shapes}`;
}

/**
 * `?filter=` is an IssueFilter object, JSON, base64'd (sometimes base64url),
 * sometimes percent-encoded on top of that by whatever copied the link.
 *
 * Returns null for anything that does not come out as a JSON object — an
 * undecodable filter means "import the whole project", never a failed parse.
 */
function decodeFilter(raw: string | null): unknown | null {
  if (!raw) return null;
  // URLSearchParams already percent-decoded once; a double-encoded link needs
  // the second pass, and a single-encoded one is unharmed by trying it.
  for (const candidate of [raw, tryPercentDecode(raw)]) {
    if (!candidate) continue;
    const decoded = tryBase64Json(candidate);
    if (decoded) return decoded;
  }
  return null;
}

function tryPercentDecode(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return decoded === value ? null : decoded;
  } catch {
    return null;
  }
}

function tryBase64Json(value: string): Record<string, unknown> | null {
  try {
    // Buffer's base64 decoder is lenient about padding but not about the
    // base64url alphabet, so -/_ are mapped back before it sees them.
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const json = Buffer.from(normalized, "base64").toString("utf8");
    // Lenient decoding means garbage in produces garbage out rather than a
    // throw; the JSON parse below is what actually rejects a bad filter.
    const parsed: unknown = JSON.parse(json);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

/** POST a GraphQL query. Injectable so tests never touch the network. */
export type LinearGraphql = (
  query: string,
  variables: Record<string, unknown>,
  apiKey: string,
) => Promise<unknown>;

const defaultGraphql: LinearGraphql = async (query, variables, apiKey) => {
  const res = await fetch(LINEAR_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // Bare, not "Bearer" — see the API notes at the top of this file.
      authorization: apiKey,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    throw new HttpError(502, `Linear API returned HTTP ${res.status}`);
  }
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new HttpError(502, "Linear API returned a non-JSON response");
  }
};

let graphql: LinearGraphql = defaultGraphql;

/** Swap the GraphQL transport (tests). Pass null to restore the default. */
export function setLinearGraphql(fn: LinearGraphql | null): void {
  graphql = fn ?? defaultGraphql;
}

const ISSUE_QUERY =
  "query Issue($id: String!) { issue(id: $id) { identifier title description url } }";

const PROJECTS_QUERY =
  "query Projects($filter: ProjectFilter!) { projects(filter: $filter, first: 2) { nodes { id name } } }";

const ISSUES_QUERY =
  "query Issues($filter: IssueFilter!, $first: Int!) { issues(filter: $filter, first: $first) { nodes { identifier title description url } } }";

/**
 * Resolve a parsed URL to importable items — one per Linear issue, so a
 * project link fans out and an issue link does not.
 *
 * Failures are user-facing on purpose: a project that no longer exists is a 404
 * about the pasted link, and anything Linear rejects is a 502 carrying Linear's
 * own wording, because we cannot say anything more useful about it than it can.
 */
export async function fetchLinearItems(
  ref: LinearRef,
  apiKey: string,
): Promise<SourceItem[]> {
  if (ref.kind === "issue") {
    const data = await runQuery(ISSUE_QUERY, { id: ref.key }, apiKey);
    const item = toItem(data.issue, ref);
    return item ? [item] : [];
  }

  const projects = await runQuery(
    PROJECTS_QUERY,
    { filter: { slugId: { eq: ref.projectSlugId } } },
    apiKey,
  );
  const projectId = asString(asRecord(nodesOf(projects.projects)[0])?.id);
  if (!projectId) {
    throw new HttpError(404, "No Linear project matches this URL");
  }

  const issues = await runQuery(
    ISSUES_QUERY,
    {
      filter: {
        and: [
          { project: { id: { eq: projectId } } },
          ...(ref.filter ? [ref.filter] : []),
        ],
      },
      first: ISSUE_PAGE_SIZE,
    },
    apiKey,
  );
  return nodesOf(issues.issues)
    .map((node) => toItem(node, ref))
    .filter((item): item is SourceItem => item !== null);
}

/** Run one query and hand back its `data`, having raised anything Linear said. */
async function runQuery(
  query: string,
  variables: Record<string, unknown>,
  apiKey: string,
): Promise<Record<string, unknown>> {
  const body = asRecord(await graphql(query, variables, apiKey));
  if (!body) throw new HttpError(502, "Linear API returned an unreadable body");
  const message = firstErrorMessage(body.errors);
  if (message) throw new HttpError(502, message);
  return asRecord(body.data) ?? {};
}

/** A GraphQL failure is a 200 with `errors`; surface Linear's own first line. */
function firstErrorMessage(errors: unknown): string | null {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  for (const entry of errors) {
    const message = asString(asRecord(entry)?.message);
    if (message) return message;
  }
  return "Linear rejected the query";
}

function nodesOf(connection: unknown): unknown[] {
  const nodes = asRecord(connection)?.nodes;
  return Array.isArray(nodes) ? nodes : [];
}

/**
 * One issue node -> one SourceItem, or null when the node is too thin to be
 * worth a draft. Nothing here trusts a field's presence: this is a hand-written
 * selection set against an API that can null any of them out.
 */
function toItem(node: unknown, ref: LinearRef): SourceItem | null {
  const record = asRecord(node);
  if (!record) return null;
  const identifier = asString(record.identifier);
  const title = asString(record.title);
  if (!identifier || !title) return null;
  return {
    source: "linear",
    ref: `linear:${identifier}`,
    url: asString(record.url) ?? issueUrl(ref.org, identifier),
    title: `${identifier}: ${title}`,
    body: asString(record.description),
  };
}

/**
 * Where an issue lives when Linear did not return its `url`. Linear resolves
 * the slug-less form, so this is a working link for any issue in the org —
 * including one reached through a project URL, whose own address we no longer
 * have (LinearRef carries no original URL).
 */
function issueUrl(org: string, identifier: string): string {
  return `https://linear.app/${org}/issue/${identifier}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** A string with something in it, or null — blank is as absent as missing. */
function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
