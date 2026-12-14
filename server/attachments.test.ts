import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ATTACHMENTS_DIR,
  attachmentFileName,
  extensionForMime,
  isSafeAttachmentName,
  mimeForName,
  readAttachment,
  writeAttachment,
} from "./attachments.ts";

describe("extensionForMime", () => {
  it("maps the accepted image types", () => {
    expect(extensionForMime("image/png")).toBe("png");
    expect(extensionForMime("image/jpeg")).toBe("jpg");
    expect(extensionForMime("image/gif")).toBe("gif");
    expect(extensionForMime("image/webp")).toBe("webp");
  });

  it("ignores parameters and case", () => {
    expect(extensionForMime("IMAGE/PNG; charset=binary")).toBe("png");
  });

  it("rejects everything else", () => {
    expect(extensionForMime("image/svg+xml")).toBeNull();
    expect(extensionForMime("application/json")).toBeNull();
    expect(extensionForMime("")).toBeNull();
  });
});

describe("mimeForName", () => {
  it("resolves stored extensions", () => {
    expect(mimeForName("shot-1a2b.png")).toBe("image/png");
    expect(mimeForName("shot-1a2b.jpg")).toBe("image/jpeg");
  });

  it("rejects extensions the upload route never writes", () => {
    expect(mimeForName("shot.svg")).toBeNull();
    expect(mimeForName("noext")).toBeNull();
  });
});

describe("attachmentFileName", () => {
  it("slugs the client name and keeps the suffix + validated extension", () => {
    expect(
      attachmentFileName(
        "CleanShot 2026-08-31 at 14.51.43@2x.png",
        "png",
        "abcd1234",
      ),
    ).toBe("cleanshot-2026-08-31-at-14-51-43-2x-abcd1234.png");
  });

  it("falls back to 'image' when nothing sluggable remains", () => {
    expect(attachmentFileName("画面.png", "png", "abcd1234")).toBe(
      "image-abcd1234.png",
    );
  });

  it("caps runaway names", () => {
    const name = attachmentFileName("x".repeat(300) + ".png", "png", "ff");
    expect(name.length).toBeLessThanOrEqual(40 + ".ff.png".length + 1);
  });
});

describe("isSafeAttachmentName", () => {
  it("accepts names this module generates", () => {
    expect(isSafeAttachmentName("cleanshot-1a2b3c4d.png")).toBe(true);
  });

  it("rejects traversal and separators", () => {
    expect(isSafeAttachmentName("../secrets.png")).toBe(false);
    expect(isSafeAttachmentName("a/../../b.png")).toBe(false);
    expect(isSafeAttachmentName("dir/name.png")).toBe(false);
    expect(isSafeAttachmentName(".hidden.png")).toBe(false);
    expect(isSafeAttachmentName("")).toBe(false);
  });
});

describe("write + read round-trip", () => {
  let repo = "";

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-att-"));
  });

  afterAll(async () => {
    if (repo) await fs.rm(repo, { recursive: true, force: true });
  });

  it("stores under the attachments dir and reads back with the right mime", async () => {
    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const saved = await writeAttachment(repo, "My Shot.png", "image/png", data);
    expect(saved.markdownPath).toBe(`${ATTACHMENTS_DIR}/${saved.fileName}`);
    expect(saved.fileName.startsWith("my-shot-")).toBe(true);
    expect(saved.fileName.endsWith(".png")).toBe(true);

    const found = await readAttachment(repo, saved.fileName);
    expect(found).not.toBeNull();
    expect(found?.mime).toBe("image/png");
    expect(found?.data.equals(data)).toBe(true);
  });

  it("refuses to write an unaccepted type", async () => {
    await expect(
      writeAttachment(repo, "evil.svg", "image/svg+xml", Buffer.from("x")),
    ).rejects.toThrow(/unsupported/);
  });

  it("answers null (never a path escape) for hostile names", async () => {
    expect(await readAttachment(repo, "../../etc/passwd")).toBeNull();
    expect(await readAttachment(repo, "missing-abcd1234.png")).toBeNull();
  });
});
