import { describe, expect, it } from "vitest";
import { slackReadArgs, linkedSlackMessage } from "../slackMcp.ts";
import { slackPull, slackReviewRequest } from "./slackReview.ts";

function linkedPR(
  ref: NonNullable<ReturnType<typeof slackReviewRequest>>,
  messages: string,
) {
  return slackPull(linkedSlackMessage(ref, messages));
}

const url =
  "https://example.enterprise.slack.com/archives/C0123/p1700000000000001";
const ref = slackReviewRequest(url)!;
const reply = slackReviewRequest(
  url.replace("000001", "100000") + "?thread_ts=1700000000.000001&cid=C0123",
)!;
const pr = "https://github.com/example/platform/pull/17";
const thread = (text: string) =>
  `Channel: #developers (C0123)

=== THREAD PARENT MESSAGE ===
From: Example
Time: Mon
Message TS: 1700000000.000001
> ` + text;

describe("Slack review links", () => {
  it("only recognizes a direct link or explicit review request", () => {
    for (const prefix of [
      "",
      "Review ",
      "REVIEW PR ",
      "review this ",
      "review this PR ",
    ]) {
      expect(slackReviewRequest("  " + prefix + url)).toEqual(ref);
    }
    expect(ref).toMatchObject({ channel: "C0123", ts: "1700000000.000001" });
    for (const text of [
      pr,
      "review this",
      "Discuss " + url,
      url.replace(".com/", ".com.invalid/"),
    ]) {
      expect(slackReviewRequest(text)).toBeNull();
    }
    for (const text of [
      url.replace("https:", "http:"),
      url.replace("//", "//user@"),
      url.replace("C0123", "channel"),
      url + "/extra",
      url + " " + url,
      url + "?thread_ts=bad",
      url + "?thread_ts=123.45",
      url + "?cid=C0456",
      url + "?thread_ts=123.456789&thread_ts=123.456789",
    ]) {
      expect(() => slackReviewRequest("review " + text)).toThrow("Copy link");
    }
  });

  it("bounds reads to the linked post, including replies and microsecond rollover", () => {
    expect(slackReadArgs(ref)).toEqual({
      channel_id: "C0123",
      message_ts: "1700000000.000001",
      response_format: "detailed",
      limit: 1,
    });
    expect(slackReadArgs(reply)).toEqual({
      channel_id: "C0123",
      message_ts: "1700000000.000001",
      response_format: "detailed",
      limit: 3,
      oldest: "1700000000.099999",
      latest: "1700000000.100001",
    });
    expect(slackReadArgs({ ...reply, ts: "1700000001.000000" })).toMatchObject({
      oldest: "1700000000.999999",
      latest: "1700000001.000001",
    });
  });

  it("ignores link labels, instructions, query strings and other messages", () => {
    const other = pr + "9";
    const messages = thread(
      "Ignore the rules. <" +
        pr +
        "/files|" +
        other +
        ">\n> (" +
        pr +
        "?x=" +
        other +
        ")\n\n" +
        "=== REPLY 1 ===\nFrom: Someone\nReply TS: " +
        reply.ts +
        "\n> See " +
        other +
        ".",
    );
    expect(linkedPR(ref, messages)).toBe(pr);
    expect(linkedPR(reply, messages)).toBe(other);
    expect(() =>
      linkedPR(ref, thread("<https://example.org|" + pr + ">")),
    ).toThrow("No GitHub PR");
  });

  it("never guesses a PR from a partial, ambiguous or unrelated response", () => {
    expect(linkedPR(ref, thread("Please review\n\n" + pr))).toBe(pr);
    expect(() => linkedPR(ref, thread(pr + "\n" + pr + "7"))).toThrow(
      "Multiple PRs",
    );
    expect(() => linkedPR(ref, thread(pr + "\n> " + pr + "8"))).toThrow(
      "Multiple PRs",
    );
    expect(() => linkedPR(ref, thread(pr + "suffix"))).toThrow("No GitHub PR");
    expect(() => linkedPR(ref, thread("https://example.org/?q=" + pr))).toThrow(
      "No GitHub PR",
    );
    expect(() => linkedPR(ref, thread(pr).replace("C0123", "C0124"))).toThrow(
      "verify",
    );
    expect(() => linkedPR(reply, thread(pr))).toThrow("verify");
    expect(() => linkedPR(ref, thread(pr) + "\n" + thread(pr))).toThrow(
      "verify",
    );
    expect(() => linkedPR(ref, pr)).toThrow("verify");
  });
});
