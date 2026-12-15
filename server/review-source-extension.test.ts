import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";
import reviewSourceExtension, {
  reviewContext,
  sourceToolNames,
  sourceTools,
} from "./review-source-extension.ts";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-source-"));
  roots.push(root);
  const dir = path.join(root, "repo");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=Demo",
        "-c",
        "user.email=demo@example.org",
        ...args,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_ALLOW_PROTOCOL: "",
        },
      },
    ).trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "initial\nline two\n");
  fs.writeFileSync(path.join(root, "other"), "PRIVATE OUTSIDE");
  fs.symlinkSync("../other", path.join(dir, "link"));
  git("add", ".");
  git("commit", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "committed\nline two\n");
  git("commit", "-qam", "Change");
  const head = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "PRIVATE CHANGE\n");
  git("add", "src/index.ts");
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "PRIVATE LOCAL\n");
  fs.writeFileSync(path.join(dir, ".env"), "PRIVATE IGNORED");
  fs.writeFileSync(path.join(dir, "untracked"), "PRIVATE UNTRACKED");
  return { dir, base, head, git };
}
describe("named review source", () => {
  it("prefers the PR head, then its base, then a fixed local commit", () => {
    const { dir, head, base } = fixture();
    const unknown = "f".repeat(40);
    expect(reviewContext(dir, head, base)).toEqual({
      kind: "head",
      commit: head,
    });
    expect(reviewContext(dir, unknown, base)).toEqual({
      kind: "base",
      commit: base,
    });
    expect(reviewContext(dir, unknown, "HEAD~")).toEqual({
      kind: "local",
      commit: head,
    });
    const previous = { kind: "base" as const, commit: base };
    expect(reviewContext(dir, head, undefined, previous)).toEqual(previous);
    expect(
      reviewContext(dir, head, undefined, { ...previous, commit: unknown }),
    ).toBeUndefined();
    expect(() => sourceTools(dir, "HEAD")).toThrow();
  });
  it("exposes only committed text and paths from the pinned tree", async () => {
    const { dir, head, base, git } = fixture();
    const before = git("status", "--porcelain");
    const [read, list, search] = sourceTools(dir, head);
    const call = async (tool: typeof read, input: object) =>
      (await tool!.execute("test", input)).content[0]!.text;
    expect(await call(list, {})).toContain("src");
    expect(await call(list, { query: "index" })).toContain("src/index.ts");
    expect(await call(list, { path: "src" })).toContain("index.ts");
    expect(await call(read, { path: "./src/index.ts" })).toContain(
      "1: committed",
    );
    expect(await call(read, { path: "src/index.ts", offset: 2 })).toMatch(
      /^2: line two/,
    );
    expect(
      await call(sourceTools(dir, base)[0], { path: "src/index.ts" }),
    ).toContain("1: initial");
    expect(await call(search, { query: "line two", path: "src" })).toContain(
      "src/index.ts:2:line two",
    );
    expect(await call(search, { query: "PRIVATE" })).toBe("(empty)");
    expect(await call(list, {})).not.toMatch(/\.env|untracked/);
    for (const file of [
      ".env",
      "untracked",
      "../other",
      "/etc/passwd",
      "src/../../other",
      ":/",
      "./.git/config",
      "src/.git/HEAD",
      "HEAD:src/index.ts",
    ]) {
      await expect(call(read, { path: file })).rejects.toThrow();
    }
    // Reading a symlink object returns its stored path, never its target.
    expect(await call(read, { path: "link" })).toBe("1: ../other");
    await expect(call(list, { path: "../" })).rejects.toThrow();
    await expect(call(search, { path: "*", query: "initial" })).resolves.toBe(
      "(empty)",
    );
    await expect(
      call(search, { path: "../", query: "PRIVATE" }),
    ).rejects.toThrow();
    expect(git("status", "--porcelain")).toEqual(before);
  });
  it("registers only the three dedicated tools with Pi", () => {
    const { dir, head } = fixture();
    vi.stubEnv("WORKGRAPHD_REVIEW_REPO", dir);
    vi.stubEnv("WORKGRAPHD_REVIEW_COMMIT", head);
    const tools: string[] = [];
    reviewSourceExtension({
      registerTool(t) {
        tools.push(t.name);
      },
    });
    expect(tools).toEqual(sourceToolNames);
    expect(tools).toEqual(["repo_read", "repo_list", "repo_search"]);
  });
});
