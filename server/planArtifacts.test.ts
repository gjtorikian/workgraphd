import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TimelineEvent } from "../shared/types.ts";
import { readPlanArtifact } from "./planArtifacts.ts";

let root: string;
let repo: string;
let output: string;
const event = (
  file = output,
  changes: Partial<TimelineEvent> = {},
): TimelineEvent => ({
  id: "record",
  kind: "lease",
  label: "run-completed",
  role: "planner",
  actor: null,
  detail: null,
  at: "2026-09-10T10:00:00Z",
  artifacts: [file],
  ...changes,
});
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-plan-"));
  repo = path.join(root, "repo");
  vi.stubEnv("PWUI_PI_HOME", path.join(root, "pi"));
  await fs.mkdir(path.join(repo, ".workgraph"), { recursive: true });
  output = path.join(repo, ".workgraph", "planner_output.md");
  await fs.writeFile(
    output,
    "# Full plan\n\n" + "Complete step. ".repeat(1000),
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
it("previews the full recorded planner text", async () => {
  expect(await readPlanArtifact(repo, [event()], "record", 0)).toEqual({
    name: "planner_output.md",
    text: await fs.readFile(output, "utf8"),
  });
});
it("requires an exact recorded planner artifact, never a caller-supplied path or another role", async () => {
  for (const [id, index] of [
    [output, 0],
    ["record", -1],
    ["record", 0.5],
    ["record", 5],
  ] as const) {
    await expect(
      readPlanArtifact(repo, [event()], id, index),
    ).rejects.toMatchObject({ status: 404 });
  }
  await expect(
    readPlanArtifact(
      repo,
      [event(output, { role: "implementer" })],
      "record",
      0,
    ),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    readPlanArtifact(repo, [event(output + ".jsonl")], "record", 0),
  ).rejects.toMatchObject({ status: 404 });
});
it("refuses files and symlinks outside artifact roots", async () => {
  const outside = path.join(root, "private.md");
  const link = path.join(repo, ".workgraph", "linked.md");
  await fs.writeFile(outside, "private");
  await fs.symlink(outside, link);
  for (const file of [outside, link])
    await expect(
      readPlanArtifact(repo, [event(file)], "record", 0),
    ).rejects.toMatchObject({ status: 403 });
});
it("supports Pi session folders reached through the user's config symlink", async () => {
  const actual = path.join(root, "sessions");
  await fs.mkdir(actual);
  await fs.mkdir(path.join(root, "pi"));
  await fs.symlink(actual, path.join(root, "pi", "sessions"));
  const file = path.join(root, "pi", "sessions", "output.md");
  await fs.writeFile(file, "session plan");
  expect((await readPlanArtifact(repo, [event(file)], "record", 0)).text).toBe(
    "session plan",
  );
});
it("reports removed and oversized artifacts explicitly", async () => {
  await expect(
    readPlanArtifact(repo, [event(output + ".txt")], "record", 0),
  ).rejects.toMatchObject({ status: 404 });
  await fs.writeFile(output, Buffer.alloc(1024 * 1024 + 1));
  await expect(
    readPlanArtifact(repo, [event()], "record", 0),
  ).rejects.toMatchObject({ status: 413 });
});

it("honors the Pi runtime session directory without broadening file access", async () => {
  vi.stubEnv("PWUI_PI_HOME", undefined);
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "runtime-pi"));
  const sessions = path.join(root, "runtime-pi", "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const file = path.join(sessions, "output.md");
  await fs.writeFile(file, "configured session plan");
  expect((await readPlanArtifact(repo, [event(file)], "record", 0)).text).toBe(
    "configured session plan",
  );
});
