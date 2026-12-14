/**
 * Issue attachments: images dropped into a description are written to the
 * repo at `.workgraph/attachments/` and referenced from the description as
 * repo-relative markdown, so an executor whose cwd is the repo can open the
 * exact path the human saw. The UI reads them back through the GET route.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/** Repo-relative directory attachments are written to. */
export const ATTACHMENTS_DIR = ".workgraph/attachments";

/**
 * Image types the upload route accepts, mapped to the extension the serve
 * route later trusts. The extension always comes from the validated MIME —
 * never from the client's filename.
 */
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export const ACCEPTED_MIMES = Object.keys(EXT_BY_MIME);

/** File extension for an image content-type; null = not an accepted image. */
export function extensionForMime(mime: string): string | null {
  const bare = (mime.toLowerCase().split(";")[0] ?? "").trim();
  return EXT_BY_MIME[bare] ?? null;
}

/** Content-type for a stored attachment name; null = not something we serve. */
export function mimeForName(name: string): string | null {
  const ext = path.extname(name).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] ?? null;
}

/**
 * Stored filename: a slug of the client's name (context for whoever reads
 * the markdown) plus a random suffix so two "CleanShot ....png" drops never
 * collide.
 */
export function attachmentFileName(
  original: string,
  ext: string,
  suffix: string = crypto.randomBytes(4).toString("hex"),
): string {
  const base =
    path
      .basename(original, path.extname(original))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "image";
  return `${base}-${suffix}.${ext}`;
}

/**
 * A servable name is one path segment shaped like the names this module
 * generates. Everything else — separators, traversal, dotfiles — is a 404,
 * which is what keeps the GET route from ever leaving ATTACHMENTS_DIR.
 */
export function isSafeAttachmentName(name: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/.test(name) && !name.includes("..");
}

export interface StoredAttachment {
  fileName: string;
  /** Repo-relative markdown target, e.g. ".workgraph/attachments/shot-1a2b.png". */
  markdownPath: string;
}

export async function writeAttachment(
  repoPath: string,
  originalName: string,
  mime: string,
  data: Buffer,
): Promise<StoredAttachment> {
  const ext = extensionForMime(mime);
  if (!ext) throw new Error(`unsupported attachment type ${mime}`);
  const dir = path.join(repoPath, ATTACHMENTS_DIR);
  await fs.mkdir(dir, { recursive: true });
  const fileName = attachmentFileName(originalName, ext);
  // "wx" — the random suffix makes collisions unlikely; refusing to overwrite
  // makes them harmless.
  await fs.writeFile(path.join(dir, fileName), data, { flag: "wx" });
  return { fileName, markdownPath: `${ATTACHMENTS_DIR}/${fileName}` };
}

export async function readAttachment(
  repoPath: string,
  name: string,
): Promise<{ data: Buffer; mime: string } | null> {
  if (!isSafeAttachmentName(name)) return null;
  const mime = mimeForName(name);
  if (!mime) return null;
  try {
    const data = await fs.readFile(path.join(repoPath, ATTACHMENTS_DIR, name));
    return { data, mime };
  } catch {
    return null;
  }
}
