import { describe, expect, it } from "vitest";
import { readSlackThread } from "./slackMcp.ts";
import {
  describeSlackUrl,
  fetchSlackItems,
  parseSlackUrl,
  type SlackRef,
} from "./slack.ts";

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

  it("rejects an unverifiable parent or channel instead of reading another message", () => {
    for (const suffix of [
      "?thread_ts=nonsense",
      "?thread_ts=",
      "?cid=C9",
      "/unexpected",
    ]) {
      expect(parseSlackUrl(PERMALINK + suffix)).toBeNull();
    }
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

describe("Slack thread imports through Pi", () => {
  const ref = parseSlackUrl(
    PERMALINK + "?thread_ts=1712345600.000100&cid=C0123ABCD",
  )!;
  const channel = "Channel: #acme (C0123ABCD)\n\n";
  const parent =
    "=== THREAD PARENT MESSAGE ===\nFrom: Sam\nMessage TS: 1712345600.000100\n> Parent\n> Second line";
  const reply =
    "\n\n=== REPLY 1 ===\nFrom: Jo\nReply TS: 1712345678.901234\n> Reply";
  const done = "There are no more messages in this thread.\n";
  it("uses the opener for the title and the parent as a stable source ref even from a reply", async () => {
    const items = await fetchSlackItems(ref, async (asked) => {
      expect(asked).toEqual({
        ...REF,
        url: ref.url,
        threadTs: "1712345600.000100",
      });
      return readSlackThread(asked, async (args) => {
        expect(args.message_ts).toBe(ref.threadTs);
        expect(args).not.toHaveProperty("oldest");
        return { messages: channel + parent + reply, pagination: done };
      });
    });
    expect(items).toEqual([
      {
        source: "slack",
        ref: "slack:C0123ABCD/p1712345600000100",
        url: ref.url,
        title: "Parent",
        body: "Sam · 1712345600.000100\nParent\nSecond line\n\nJo · 1712345678.901234\nReply",
      },
    ]);
  });
  it("keeps multiline posts, blank lines and indentation without copying thread metadata", async () => {
    const response = await readSlackThread(ref, async () => ({
      messages:
        channel +
        parent +
        "\n\n    return item" +
        reply +
        "\nFollow up\n\nNo thread replies found.",
      pagination: done,
    }));
    expect(response.body).toBe(
      "Sam · 1712345600.000100\nParent\nSecond line\n\n    return item\n\nJo · 1712345678.901234\nReply\nFollow up",
    );
    for (const bad of [
      reply.replace("Reply TS:", "Timestamp:"),
      reply.replace("From: Jo\n", ""),
      reply.replace("1712345678.901234", "unknown"),
    ]) {
      await expect(
        readSlackThread(REF, async () => ({
          messages: channel + parent + reply + bad,
          pagination: done,
        })),
      ).rejects.toThrow("verify");
    }
  });
  it("handles provider cursors and includes messages on later pages exactly once", async () => {
    const cursors: (string | undefined)[] = [];
    const response = await readSlackThread(ref, async (args) => {
      cursors.push(args.cursor);
      return args.cursor
        ? {
            messages: channel + parent + reply,
            pagination: { next_cursor: "" },
          }
        : {
            messages: channel + parent,
            pagination: { next_cursor: "c29tZS10b2tlbg==" },
          };
    });
    expect(cursors).toEqual([undefined, "c29tZS10b2tlbg=="]);
    expect(response.body.match(/Parent/g)).toHaveLength(1);
    expect(response.body.endsWith("Reply")).toBe(true);
  });
  it("rejects an incomplete, inconsistent or inaccessible thread", async () => {
    for (const pagination of [
      undefined,
      "more pages",
      "cursor: repeats",
      { next_cursor: "repeats" },
    ]) {
      await expect(
        readSlackThread(ref, async () => ({
          messages: channel + parent + reply,
          pagination,
        })),
      ).rejects.toThrow("complete");
    }
    await expect(
      readSlackThread(ref, async () => ({
        messages: channel + parent,
        pagination: done,
      })),
    ).rejects.toThrow("verify");
    await expect(
      readSlackThread(ref, async () => ({
        messages: channel + reply,
        pagination: done,
      })),
    ).rejects.toThrow("complete");
    await expect(
      readSlackThread(ref, async (args) =>
        args.cursor
          ? {
              messages: channel + parent.replace("Parent", "Edited") + reply,
              pagination: done,
            }
          : { messages: channel + parent, pagination: "cursor: next" },
      ),
    ).rejects.toThrow("complete");
  });
  it.each([80, 81])(
    "bounds a %i character title, keeping the full transcript",
    async (n) => {
      const opening = "a".repeat(n);
      const items = await fetchSlackItems(REF, async () => ({
        opening,
        body: opening + "\nother",
      }));
      expect(items[0]!.title).toBe("a".repeat(80) + (n > 80 ? "…" : ""));
      expect(items[0]!.body).toBe(opening + "\nother");
    },
  );
  it("never starts a link-only task on an access failure", async () => {
    await expect(
      fetchSlackItems(REF, async () => {
        throw Error("no access");
      }),
    ).rejects.toThrow("no access");
  });
});
