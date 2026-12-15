import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { insideSandbox, validateProjects } from "../admin.ts";
import { resolveRepoRoot } from "../store.ts";
import { projectIdFor } from "../registry.ts";
import { HttpError } from "../httpError.ts";
import { reviewInFlight } from "../../shared/review.ts";
import type { View } from "./view.ts";
import { clean, type Receipt } from "./journal.ts";

export function repository(path: string) {
  try {
    const origin = execFileSync(
      "git",
      ["config", "--get", "remote.origin.url"],
      {
        cwd: path,
        timeout: 2000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const m =
      /^(?:(?:https?|ssh):\/\/(?:[^/]*@)?github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(
        origin,
      );
    return m?.[1];
  } catch {
    return;
  }
}
export function checkoutPath(input: string) {
  const root = input.startsWith("~/")
    ? path.join(os.homedir(), input.slice(2))
    : input;
  if (!path.isAbsolute(root) || /[\x00-\x1f\x7f]/.test(root))
    throw new HttpError(
      400,
      "Use an absolute checkout path or ~/ on the host.",
    );
  try {
    return fs.realpathSync(root);
  } catch {
    throw new HttpError(400, "Checkout path unavailable on this host.");
  }
}

export async function register(v: View, root: string, r: Receipt) {
  const id = projectIdFor(root);
  if (v.registry.get(id) || v.registry.findByPath(root))
    throw new HttpError(409, "Checkout already registered.");
  if (
    (Number(process.env.WORKGRAPHD_PORT || 4517) !== 4517 ||
      process.env.WORKGRAPHD_SANDBOX) &&
    !insideSandbox(root)
  )
    throw new HttpError(403, "Checkout or store outside the sandbox.");
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: root,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (fs.realpathSync(top.replace(/\n$/, "")) !== root) throw Error();
  } catch {
    throw new HttpError(400, "Choose the root of an existing Git checkout.");
  }
  try {
    // Linked worktrees may resolve to the same central store even before
    // either checkout has created a database.
    const identity = fs.realpathSync(resolveRepoRoot(root));
    if (
      v.registry
        .list()
        .some(
          (entry) => fs.realpathSync(resolveRepoRoot(entry.path)) === identity,
        )
    )
      throw Error();
    validateProjects(
      [...v.registry.list(), { id, path: root, name: path.basename(root) }],
      true,
    );
  } catch {
    throw new HttpError(
      409,
      "Duplicate checkout, shared store or invalid project database.",
    );
  }
  const repo = repository(root);
  const entry = await v.registry.add(root);
  v.registrations.set(id, r.commandId);
  if (repo) v.repos.set(id, repo);
  v.store.sync();
  r.results.push({ projectId: id, outcome: "registered" });
  r.summary = "Registered " + clean(entry.name);
  if (!repo)
    r.warnings.push(
      "No GitHub origin found. Discovery will skip this checkout.",
    );
}

export async function unregister(
  v: View,
  id: string,
  version: string,
  r: Receipt,
) {
  const p = v.project(id);
  if (p.version !== version)
    throw new HttpError(409, "Project changed. Refresh before removing it.");
  if (v.journal.metadataOnly.has(id))
    throw new HttpError(409, "Remove the metadata-only host setting first.");
  if (
    ["starting", "running", "stopping"].includes(p.coordinator) ||
    v.store.issuesCached(id).some(reviewInFlight) ||
    v.snapshot().issues.some((i) => i.target.projectId === id)
  )
    throw new HttpError(
      409,
      "This project still has work. Check its Inbox and coordinator first.",
    );
  if (!(await v.registry.remove(id)))
    throw new HttpError(409, "Project already removed.");
  v.registrations.delete(id);
  v.repos.delete(id);
  v.store.sync();
  r.results.push({ projectId: id, outcome: "unregistered" });
  r.summary =
    "Unregistered " + clean(p.name) + ". Files and issue history kept.";
}
