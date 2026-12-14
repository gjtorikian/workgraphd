import { afterEach, describe, expect, it } from "vitest";
import {
  describeSlackUrl,
  fetchSlackItems,
  parseSlackUrl,
  setSlackApi,
  type SlackRef,
} from "./slack.ts";
import { HttpError } from "./workgraph.ts";

afterEach(() => {
  setSlackApi(null);
});

/** One recorded Web API call, so a test can assert what Slack was asked. */
interface Call {
  method: string;
  params: Record<string, string>;
  token: string;
}

/** Install a seam that answers each call from `responses`, in order. */
function stubSlack(responses: unknown[]): Call[] {
  const calls: Call[] = [];
  setSlackApi(async (method, params, token) => {
    calls.push({ method, params, token });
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

const PERMALINK = "https://acme.slack.com/archives/C0123ABCD/p1712345678901234";

const REF: SlackRef = {
  channel: "C0123ABCD",
  ts: "1712345678.901234",
  threadTs: null,
  url: PERMALINK,
};

describe("parseSlackUrl", () => {
  it("reads a permalink, putting the dot back into the ts", () => {
    expect(parseSlackUrl(PERMALINK)).toEqual(REF);
  });

  /** The microsecond half is fixed-width; the seconds half is not. */
  it("splits before the last six digits whatever the ts length", () => {
    expect(
      parseSlackUrl("https://acme.slack.com/archives/C01/p1234567"),
    ).toMatchObject({ ts: "1.234567" });
    expect(
      parseSlackUrl(
        "https://acme.slack.com/archives/C01/p99991712345678901234",
      ),
    ).toMatchObject({ ts: "99991712345678.901234" });
  });

  it("picks up thread_ts when the link points at a reply", () => {
    expect(
      parseSlackUrl(`${PERMALINK}?thread_ts=1712345600.000100&cid=C0123ABCD`),
    ).toMatchObject({
      ts: "1712345678.901234",
      threadTs: "1712345600.000100",
    });
  });

  it("keeps the permalink exactly as pasted", () => {
    const withQuery = `${PERMALINK}?thread_ts=1712345600.000100&cid=C0123ABCD`;
    expect(parseSlackUrl(withQuery)?.url).toBe(withQuery);
  });

  it("treats a malformed thread_ts as absent rather than failing", () => {
    expect(parseSlackUrl(`${PERMALINK}?thread_ts=nonsense`)).toMatchObject({
      threadTs: null,
    });
  });

  it("tolerates a trailing slash", () => {
    expect(parseSlackUrl(`${PERMALINK}/`)).toMatchObject({
      channel: "C0123ABCD",
      ts: "1712345678.901234",
    });
  });

  it("accepts any workspace subdomain", () => {
    expect(
      parseSlackUrl("https://some-other-team.slack.com/archives/C9/p1234567"),
    ).toMatchObject({ channel: "C9" });
  });

  const rejected: Record<string, string> = {
    "a channel link with no message":
      "https://acme.slack.com/archives/C0123ABCD",
    "a lowercase channel id":
      "https://acme.slack.com/archives/c0123abcd/p1712345678901234",
    "a single-character channel id":
      "https://acme.slack.com/archives/C/p1712345678901234",
    "a p-number that is too short":
      "https://acme.slack.com/archives/C0123ABCD/p123456",
    "a message id with no p prefix":
      "https://acme.slack.com/archives/C0123ABCD/1712345678901234",
    "a non-numeric p-number":
      "https://acme.slack.com/archives/C0123ABCD/pabcdefgh",
    "some other Slack path": "https://acme.slack.com/messages/C0123ABCD",
    "bare slack.com": "https://slack.com/archives/C0123ABCD/p1712345678901234",
    "a lookalike host":
      "https://acme.slack.com.evil.test/archives/C0123ABCD/p1712345678901234",
    "a plaintext scheme":
      "http://acme.slack.com/archives/C0123ABCD/p1712345678901234",
    "a Linear link": "https://linear.app/acme/issue/ENG-123",
    "outright garbage": "not a url at all",
    "an empty string": "",
  };

  for (const [what, url] of Object.entries(rejected)) {
    it(`returns null for ${what}`, () => {
      expect(parseSlackUrl(url)).toBeNull();
    });
  }

  describe("describeSlackUrl", () => {
    /** Same property as the other two adapters': a Slack link the parser
     * refuses must always come back with a reason, never a shrug. */
    it("explains every Slack URL the parser rejects", () => {
      const unexplained = Object.entries(rejected)
        .filter(([, url]) => {
          let host: string;
          try {
            host = new URL(url).hostname.toLowerCase();
          } catch {
            return false;
          }
          const isSlack = host === "slack.com" || host.endsWith(".slack.com");
          return isSlack && describeSlackUrl(url) === null;
        })
        .map(([what]) => what);
      expect(unexplained).toEqual([]);
    });

    it("stays out of the way for hosts that are not Slack's", () => {
      for (const url of [
        "https://linear.app/acme/issue/ENG-123",
        "https://github.com/o/r/issues/1",
        // The lookalike from the table above: .slack.com must be the SUFFIX.
        "https://acme.slack.com.evil.test/archives/C0123ABCD/p1712345678901234",
        "not a url at all",
        "",
      ]) {
        expect(describeSlackUrl(url)).toBeNull();
      }
    });

    it("points at Copy link for a channel link with no message", () => {
      const reason = describeSlackUrl(
        "https://acme.slack.com/archives/C0123ABCD",
      );
      expect(reason).toContain("no message");
      expect(reason).toContain("Copy link");
      expect(reason).not.toContain("Not a Linear");
    });

    it("blames the missing workspace subdomain, not the path", () => {
      expect(
        describeSlackUrl(
          "https://slack.com/archives/C0123ABCD/p1712345678901234",
        ),
      ).toContain("no workspace subdomain");
    });

    it("names a malformed channel id", () => {
      expect(
        describeSlackUrl(
          "https://acme.slack.com/archives/c0123abcd/p1712345678901234",
        ),
      ).toContain('"c0123abcd" is not a Slack channel id');
    });
  });
});

describe("fetchSlackItems: without a token", () => {
  it("makes one link-only item and never calls the API", async () => {
    const calls = stubSlack([]);
    expect(await fetchSlackItems(REF, null)).toEqual([
      {
        source: "slack",
        ref: "slack:C0123ABCD/p1712345678901234",
        url: PERMALINK,
        title: "Slack thread in C0123ABCD",
        body: null,
      },
    ]);
    expect(calls).toEqual([]);
  });

  it("mints the same ref it would with a token, so dedup still holds", async () => {
    stubSlack([
      { ok: true, messages: [{ user: "U1", text: "Something is broken" }] },
    ]);
    const [withToken] = await fetchSlackItems(REF, "xoxb-1");
    const [withoutToken] = await fetchSlackItems(REF, null);
    expect(withToken!.ref).toBe(withoutToken!.ref);
  });
});

describe("fetchSlackItems: with a token", () => {
  it("reads the thread and folds it into ONE item", async () => {
    const calls = stubSlack([
      {
        ok: true,
        messages: [
          { user: "U1", text: "The importer drops attachments" },
          { user: "U2", text: "Repro:\nopen a link" },
        ],
      },
    ]);

    expect(await fetchSlackItems(REF, "xoxb-1")).toEqual([
      {
        source: "slack",
        ref: "slack:C0123ABCD/p1712345678901234",
        url: PERMALINK,
        title: "The importer drops attachments",
        body: "U1: The importer drops attachments\n\nU2: Repro:\nopen a link",
      },
    ]);
    expect(calls).toEqual([
      {
        method: "conversations.replies",
        params: {
          channel: "C0123ABCD",
          ts: "1712345678.901234",
          limit: "50",
        },
        token: "xoxb-1",
      },
    ]);
  });

  /** The reply's own ts would return only that message, not the thread. */
  it("asks with the parent ts when the link pointed at a reply", async () => {
    const calls = stubSlack([{ ok: true, messages: [{ text: "hi" }] }]);
    await fetchSlackItems({ ...REF, threadTs: "1712345600.000100" }, "xoxb-1");
    expect(calls[0]!.params.ts).toBe("1712345600.000100");
  });

  it("still refs the permalink's own message, not the parent", async () => {
    stubSlack([{ ok: true, messages: [{ text: "hi" }] }]);
    const items = await fetchSlackItems(
      { ...REF, threadTs: "1712345600.000100" },
      "xoxb-1",
    );
    expect(items[0]!.ref).toBe("slack:C0123ABCD/p1712345678901234");
  });

  it("titles the card with the first LINE of the opener", async () => {
    stubSlack([
      {
        ok: true,
        messages: [{ user: "U1", text: "Importer bug\n\nlong details follow" }],
      },
    ]);
    expect((await fetchSlackItems(REF, "xoxb-1"))[0]!.title).toBe(
      "Importer bug",
    );
  });

  it("truncates a long opener to 80 characters plus an ellipsis", async () => {
    const long = "x".repeat(200);
    stubSlack([{ ok: true, messages: [{ user: "U1", text: long }] }]);
    const title = (await fetchSlackItems(REF, "xoxb-1"))[0]!.title;
    expect(title).toBe(`${"x".repeat(80)}…`);
  });

  it("leaves a title of exactly 80 characters alone", async () => {
    const exact = "y".repeat(80);
    stubSlack([{ ok: true, messages: [{ user: "U1", text: exact }] }]);
    expect((await fetchSlackItems(REF, "xoxb-1"))[0]!.title).toBe(exact);
  });

  it("labels a message with no user rather than dropping it", async () => {
    stubSlack([{ ok: true, messages: [{ text: "posted by an app" }] }]);
    expect((await fetchSlackItems(REF, "xoxb-1"))[0]!.body).toBe(
      "unknown: posted by an app",
    );
  });

  it("skips textless messages (joins, file shares) in the transcript", async () => {
    stubSlack([
      {
        ok: true,
        messages: [
          { user: "U1", text: "Real message" },
          { user: "U2", subtype: "channel_join" },
          { user: "U3", text: "" },
          "nonsense",
          { user: "U4", text: "Another" },
        ],
      },
    ]);
    expect((await fetchSlackItems(REF, "xoxb-1"))[0]!.body).toBe(
      "U1: Real message\n\nU4: Another",
    );
  });

  it("falls back to the channel title when the thread has no readable text", async () => {
    stubSlack([{ ok: true, messages: [] }]);
    expect(await fetchSlackItems(REF, "xoxb-1")).toMatchObject([
      { title: "Slack thread in C0123ABCD", body: null },
    ]);
  });

  it("falls back when the opener itself is textless", async () => {
    stubSlack([
      {
        ok: true,
        messages: [{ user: "U1", subtype: "channel_join" }, { text: "later" }],
      },
    ]);
    expect(await fetchSlackItems(REF, "xoxb-1")).toMatchObject([
      { title: "Slack thread in C0123ABCD", body: "unknown: later" },
    ]);
  });
});

/** Slack reports failures as HTTP 200 with `ok:false`, so status proves nothing. */
describe("fetchSlackItems: failures", () => {
  it("raises a 502 naming Slack's error code", async () => {
    stubSlack([{ ok: false, error: "channel_not_found" }]);
    const err = await rejection(fetchSlackItems(REF, "xoxb-1"));
    expect(err.status).toBe(502);
    expect(err.message).toBe("Slack API: channel_not_found");
  });

  it("raises a 502 when ok is missing entirely", async () => {
    stubSlack([{ messages: [] }]);
    const err = await rejection(fetchSlackItems(REF, "xoxb-1"));
    expect(err.status).toBe(502);
    expect(err.message).toBe("Slack API: unknown error");
  });

  it("raises a 502 for a body that is not an object", async () => {
    stubSlack(["not a slack response"]);
    expect((await rejection(fetchSlackItems(REF, "xoxb-1"))).status).toBe(502);
  });
});
