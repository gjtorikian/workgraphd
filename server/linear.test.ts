import { afterEach, describe, expect, it } from "vitest";
import {
  describeLinearUrl,
  fetchLinearItems,
  parseLinearUrl,
  setLinearGraphql,
  type LinearRef,
} from "./linear.ts";
import { HttpError } from "./workgraph.ts";

afterEach(() => {
  setLinearGraphql(null);
});

/** One recorded GraphQL call, so a test can assert what Linear was asked. */
interface Call {
  query: string;
  variables: Record<string, unknown>;
  apiKey: string;
}

/** Install a seam that answers each call from `responses`, in order. */
function stubGraphql(responses: unknown[]): Call[] {
  const calls: Call[] = [];
  setLinearGraphql(async (query, variables, apiKey) => {
    calls.push({ query, variables, apiKey });
    return responses[calls.length - 1];
  });
  return calls;
}

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error("expected the call to reject");
}

/**
 * A real link copied out of Linear, filter and all. Everything about the
 * project-URL path is inferred from this shape, so it is the anchor case.
 */
const REAL_PROJECT_URL =
  "https://linear.app/workos/project/project-glasswing-remediation-team-applied-ai-billing-ee2ddf5bc9c4/issues?filter=eyJhbmQiOlt7ImxhYmVscyI6eyJhbmQiOlt7Im9yIjpbeyJuYW1lIjp7ImVxIjoiYWx0byJ9fSx7InBhcmVudCI6eyJuYW1lIjp7ImVxIjoiYWx0byJ9fX1dfV19fV19";

/** What that link's `?filter=` decodes to — asserted verbatim, not by shape. */
const REAL_FILTER = {
  and: [
    {
      labels: {
        and: [
          {
            or: [
              { name: { eq: "alto" } },
              { parent: { name: { eq: "alto" } } },
            ],
          },
        ],
      },
    },
  ],
};

describe("parseLinearUrl: project links", () => {
  it("reads a real project link — org, slugId, and the decoded filter", () => {
    expect(parseLinearUrl(REAL_PROJECT_URL)).toEqual({
      kind: "list",
      org: "workos",
      projectSlugId: "ee2ddf5bc9c4",
      filter: REAL_FILTER,
    });
  });

  it("takes the LAST slug segment as the slugId, not the whole slug", () => {
    const ref = parseLinearUrl(
      "https://linear.app/acme/project/some-long-name-a1b2c3d4/issues",
    );
    expect(ref).toMatchObject({ kind: "list", projectSlugId: "a1b2c3d4" });
  });

  it("accepts the bare project URL with no /issues tab", () => {
    expect(
      parseLinearUrl("https://linear.app/acme/project/thing-a1b2c3d4"),
    ).toEqual({
      kind: "list",
      org: "acme",
      projectSlugId: "a1b2c3d4",
      filter: null,
    });
  });

  it("survives a slug with no hyphen at all", () => {
    expect(
      parseLinearUrl("https://linear.app/acme/project/a1b2c3d4/issues"),
    ).toMatchObject({ projectSlugId: "a1b2c3d4" });
  });

  it("tolerates a trailing slash", () => {
    expect(
      parseLinearUrl("https://linear.app/acme/project/thing-a1b2c3d4/issues/"),
    ).toMatchObject({ kind: "list", projectSlugId: "a1b2c3d4" });
  });

  it("decodes a base64url filter (- and _ for + and /)", () => {
    const filter = { and: [{ title: { contains: "a?b>c~d" } }] };
    const encoded = Buffer.from(JSON.stringify(filter), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    expect(encoded).toMatch(/[-_]/);
    expect(
      parseLinearUrl(
        `https://linear.app/acme/project/thing-a1b2c3d4/issues?filter=${encoded}`,
      ),
    ).toMatchObject({ filter });
  });

  it("decodes a filter that was percent-encoded on top of base64", () => {
    const filter = { and: [{ title: { contains: "a?b>c~d" } }] };
    const base64 = Buffer.from(JSON.stringify(filter), "utf8").toString(
      "base64",
    );
    const url = new URL(
      "https://linear.app/acme/project/thing-a1b2c3d4/issues",
    );
    url.searchParams.set("filter", encodeURIComponent(base64));
    expect(parseLinearUrl(url.toString())).toMatchObject({ filter });
  });

  /** Refusing a plainly valid project link over its query string is worse. */
  it("degrades an undecodable filter to null WITHOUT failing the parse", () => {
    expect(
      parseLinearUrl(
        "https://linear.app/acme/project/thing-a1b2c3d4/issues?filter=%%%not-base64%%%",
      ),
    ).toEqual({
      kind: "list",
      org: "acme",
      projectSlugId: "a1b2c3d4",
      filter: null,
    });
  });

  it("degrades base64 that decodes to something other than an object", () => {
    const encoded = Buffer.from('"just a string"', "utf8").toString("base64");
    expect(
      parseLinearUrl(
        `https://linear.app/acme/project/thing-a1b2c3d4/issues?filter=${encoded}`,
      ),
    ).toMatchObject({ filter: null });
  });

  it("ignores an empty filter parameter", () => {
    expect(
      parseLinearUrl("https://linear.app/acme/project/thing-a1b2c3d4?filter="),
    ).toMatchObject({ filter: null });
  });
});

describe("parseLinearUrl: issue links", () => {
  it("reads an issue link with a title slug", () => {
    expect(
      parseLinearUrl("https://linear.app/acme/issue/ENG-123/fix-the-thing"),
    ).toEqual({ kind: "issue", org: "acme", key: "ENG-123" });
  });

  it("reads an issue link with no title slug", () => {
    expect(parseLinearUrl("https://linear.app/acme/issue/ENG-123")).toEqual({
      kind: "issue",
      org: "acme",
      key: "ENG-123",
    });
  });

  it("normalizes a lowercase key to upper case", () => {
    expect(
      parseLinearUrl("https://linear.app/acme/issue/eng-123"),
    ).toMatchObject({
      key: "ENG-123",
    });
  });

  it("accepts a team key with digits in it", () => {
    expect(
      parseLinearUrl("https://linear.app/acme/issue/A1B2-7"),
    ).toMatchObject({
      key: "A1B2-7",
    });
  });

  it("tolerates a trailing slash, a query string, and a fragment", () => {
    expect(
      parseLinearUrl(
        "https://linear.app/acme/issue/ENG-123/slug/?foo=1#comment-9",
      ),
    ).toMatchObject({ kind: "issue", key: "ENG-123" });
  });

  it("rejects an identifier with no issue number", () => {
    expect(parseLinearUrl("https://linear.app/acme/issue/ENG")).toBeNull();
  });
});

/** Shared by the parser's rejection cases and describeLinearUrl's coverage
 * property below, so the two can never drift apart. */
const rejected: Record<string, string> = {
  "a team view": "https://linear.app/workos/team/ENG/all",
  "a team board": "https://linear.app/workos/team/ENG/board",
  "the inbox": "https://linear.app/workos/inbox",
  "a cycle": "https://linear.app/workos/cycle/42",
  "some other project tab":
    "https://linear.app/acme/project/thing-a1b2c3d4/overview",
  "the org root": "https://linear.app/workos",
  "a lookalike host": "https://not-linear.app/acme/issue/ENG-123",
  "a subdomain of linear.app": "https://app.linear.app/acme/issue/ENG-123",
  "a plaintext scheme": "http://linear.app/acme/issue/ENG-123",
  "a Slack link": "https://acme.slack.com/archives/C0123ABCD/p1712345678901234",
  "outright garbage": "not a url at all",
  "an empty string": "",
};

describe("parseLinearUrl: what is not importable", () => {
  for (const [what, url] of Object.entries(rejected)) {
    it(`returns null for ${what}`, () => {
      expect(parseLinearUrl(url)).toBeNull();
    });
  }
});

describe("describeLinearUrl", () => {
  /** The property that keeps the generic "not a Linear URL" message honest: a
   * linear.app link the parser refuses must always come back with a REASON,
   * never a shrug. Anything added to the rejected table above is covered here
   * automatically. */
  it("explains every linear.app URL the parser rejects", () => {
    const unexplained = Object.entries(rejected)
      .filter(([, url]) => {
        let host: string;
        try {
          host = new URL(url).hostname.toLowerCase();
        } catch {
          return false;
        }
        return host === "linear.app" && describeLinearUrl(url) === null;
      })
      .map(([what]) => what);
    expect(unexplained).toEqual([]);
  });

  it("stays out of the way for hosts that are not Linear's", () => {
    for (const url of [
      "https://github.com/acme/repo/issues/1",
      "https://acme.slack.com/archives/C0123ABCD/p1712345678901234",
      "https://app.linear.app/acme/issue/ENG-123",
      "https://not-linear.app/acme/issue/ENG-123",
      "not a url at all",
      "",
    ]) {
      expect(describeLinearUrl(url)).toBeNull();
    }
  });

  it("names the settings page rather than denying it is Linear", () => {
    const reason = describeLinearUrl(
      "https://linear.app/workos/settings/account/security/api-keys/14b331ba",
    );
    expect(reason).toContain("settings page");
    expect(reason).toContain("/issue/ENG-123");
    // The old message claimed this was not a Linear URL. It plainly is.
    expect(reason).not.toContain("Not a Linear");
  });

  it("names the offending project tab and says to drop it", () => {
    expect(
      describeLinearUrl(
        "https://linear.app/acme/project/thing-a1b2c3d4/overview",
      ),
    ).toContain("overview tab");
  });

  it("distinguishes a malformed identifier from a missing one", () => {
    expect(describeLinearUrl("https://linear.app/acme/issue/nope")).toContain(
      "not a Linear issue identifier",
    );
    expect(describeLinearUrl("https://linear.app/acme/issue")).toContain(
      "missing its identifier",
    );
  });

  it("calls out a plaintext scheme instead of blaming the path", () => {
    expect(describeLinearUrl("http://linear.app/acme/issue/ENG-123")).toContain(
      "must be https",
    );
  });

  it("recognizes a section that sits above the org slug", () => {
    expect(describeLinearUrl("https://linear.app/settings/account")).toContain(
      "settings page",
    );
  });
});

const ISSUE_REF: LinearRef = { kind: "issue", org: "acme", key: "ENG-123" };

describe("fetchLinearItems: a single issue", () => {
  it("asks for the issue by its identifier and maps it to an item", async () => {
    const calls = stubGraphql([
      {
        data: {
          issue: {
            identifier: "ENG-123",
            title: "Fix the thing",
            description: "It is broken.",
            url: "https://linear.app/acme/issue/ENG-123/fix-the-thing",
          },
        },
      },
    ]);

    expect(await fetchLinearItems(ISSUE_REF, "lin_api_x")).toEqual([
      {
        source: "linear",
        ref: "linear:ENG-123",
        url: "https://linear.app/acme/issue/ENG-123/fix-the-thing",
        title: "ENG-123: Fix the thing",
        body: "It is broken.",
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.variables).toEqual({ id: "ENG-123" });
    expect(calls[0]!.query).toContain("issue(id: $id)");
    expect(calls[0]!.apiKey).toBe("lin_api_x");
  });

  it("falls back to a constructed URL when Linear returns none", async () => {
    stubGraphql([
      { data: { issue: { identifier: "ENG-123", title: "Fix the thing" } } },
    ]);
    expect(await fetchLinearItems(ISSUE_REF, "k")).toMatchObject([
      { url: "https://linear.app/acme/issue/ENG-123", body: null },
    ]);
  });

  it("returns nothing when the issue does not resolve", async () => {
    stubGraphql([{ data: { issue: null } }]);
    expect(await fetchLinearItems(ISSUE_REF, "k")).toEqual([]);
  });

  it("skips a node too thin to make a draft from", async () => {
    stubGraphql([{ data: { issue: { identifier: "ENG-123" } } }]);
    expect(await fetchLinearItems(ISSUE_REF, "k")).toEqual([]);
  });
});

describe("fetchLinearItems: a project list", () => {
  const listRef: LinearRef = {
    kind: "list",
    org: "workos",
    projectSlugId: "ee2ddf5bc9c4",
    filter: REAL_FILTER,
  };

  const twoIssues = {
    data: {
      issues: {
        nodes: [
          {
            identifier: "ENG-1",
            title: "First",
            description: "one",
            url: "https://linear.app/workos/issue/ENG-1",
          },
          {
            identifier: "ENG-2",
            title: "Second",
            description: null,
            url: "https://linear.app/workos/issue/ENG-2",
          },
        ],
      },
    },
  };

  it("resolves the project by slugId, then its issues, and maps them", async () => {
    const calls = stubGraphql([
      {
        data: { projects: { nodes: [{ id: "proj-uuid", name: "Glasswing" }] } },
      },
      twoIssues,
    ]);

    expect(await fetchLinearItems(listRef, "k")).toEqual([
      {
        source: "linear",
        ref: "linear:ENG-1",
        url: "https://linear.app/workos/issue/ENG-1",
        title: "ENG-1: First",
        body: "one",
      },
      {
        source: "linear",
        ref: "linear:ENG-2",
        url: "https://linear.app/workos/issue/ENG-2",
        title: "ENG-2: Second",
        body: null,
      },
    ]);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.variables).toEqual({
      filter: { slugId: { eq: "ee2ddf5bc9c4" } },
    });
    expect(calls[1]!.variables).toEqual({
      first: 100,
      filter: {
        and: [{ project: { id: { eq: "proj-uuid" } } }, REAL_FILTER],
      },
    });
  });

  it("sends only the project clause when the URL carried no filter", async () => {
    const calls = stubGraphql([
      { data: { projects: { nodes: [{ id: "proj-uuid" }] } } },
      twoIssues,
    ]);
    await fetchLinearItems({ ...listRef, filter: null }, "k");
    expect(calls[1]!.variables.filter).toEqual({
      and: [{ project: { id: { eq: "proj-uuid" } } }],
    });
  });

  it("is a 404 about the link when no project matches the slugId", async () => {
    stubGraphql([{ data: { projects: { nodes: [] } } }]);
    const err = await rejection(fetchLinearItems(listRef, "k"));
    expect(err.status).toBe(404);
    expect(err.message).toBe("No Linear project matches this URL");
  });

  it("does not run the issues query after a failed project lookup", async () => {
    const calls = stubGraphql([{ data: { projects: { nodes: [] } } }]);
    await rejection(fetchLinearItems(listRef, "k"));
    expect(calls).toHaveLength(1);
  });

  it("drops nodes missing an identifier or title, keeping the rest", async () => {
    stubGraphql([
      { data: { projects: { nodes: [{ id: "proj-uuid" }] } } },
      {
        data: {
          issues: {
            nodes: [
              { title: "No identifier" },
              { identifier: "ENG-9" },
              null,
              "nonsense",
              { identifier: "ENG-7", title: "Kept" },
            ],
          },
        },
      },
    ]);
    expect(await fetchLinearItems(listRef, "k")).toMatchObject([
      { ref: "linear:ENG-7" },
    ]);
  });

  it("reads an empty page as no items rather than an error", async () => {
    stubGraphql([
      { data: { projects: { nodes: [{ id: "proj-uuid" }] } } },
      { data: { issues: { nodes: [] } } },
    ]);
    expect(await fetchLinearItems(listRef, "k")).toEqual([]);
  });
});

/** A GraphQL failure is an HTTP 200 with `errors`, so it needs its own check. */
describe("fetchLinearItems: failures", () => {
  it("raises a 502 carrying Linear's own first error message", async () => {
    stubGraphql([
      {
        errors: [
          { message: "Authentication required, not authenticated" },
          { message: "second" },
        ],
      },
    ]);
    const err = await rejection(fetchLinearItems(ISSUE_REF, "bad-key"));
    expect(err.status).toBe(502);
    expect(err.message).toBe("Authentication required, not authenticated");
  });

  it("still says something useful when the error array has no message", async () => {
    stubGraphql([{ errors: [{}] }]);
    const err = await rejection(fetchLinearItems(ISSUE_REF, "k"));
    expect(err.status).toBe(502);
    expect(err.message).toBe("Linear rejected the query");
  });

  it("raises a 502 for a response body that is not an object", async () => {
    stubGraphql(["not a graphql response"]);
    const err = await rejection(fetchLinearItems(ISSUE_REF, "k"));
    expect(err.status).toBe(502);
  });

  it("treats a missing data payload as no items", async () => {
    stubGraphql([{}]);
    expect(await fetchLinearItems(ISSUE_REF, "k")).toEqual([]);
  });
});
