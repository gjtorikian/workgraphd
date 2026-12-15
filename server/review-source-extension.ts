/**
 * Pi tools for a requested review in a named checkout. Use only Git objects
 * from one local commit. Never expose a general filesystem tool to PR text,
 * follow a working-tree symlink, run a textconv filter, or fetch missing data.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const options = [
  "--no-replace-objects",
  "--literal-pathspecs",
  "-c",
  "core.quotePath=false",
];
export const sourceToolNames = [
  "repo_read",
  "repo_list",
  "repo_search",
] as const;

export function localGitEnv() {
  return {
    ...process.env,
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export type ReviewContext = {
  commit: string;
  kind: "head" | "base" | "local";
};

// A follow-up must use the original commit even if someone checked out
// another branch since the review. A missing object is never silently replaced.
export function reviewContext(
  root: string,
  head: string,
  base?: string,
  previous?: ReviewContext,
): ReviewContext | undefined {
  const choices = previous
    ? [[previous.kind, previous.commit] as const]
    : ([
        ["head", head],
        ["base", base],
        ["local", "HEAD"],
      ] as const);
  for (const [kind, ref] of choices) {
    if (
      !ref ||
      !(sha.test(ref) || (!previous && kind === "local" && ref === "HEAD"))
    )
      continue;
    try {
      const commit = execFileSync(
        "git",
        [...options, "rev-parse", "--verify", ref + "^{commit}"],
        {
          cwd: root,
          encoding: "utf8",
          env: localGitEnv(),
          timeout: 2500,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim();
      if (sha.test(commit) && (ref === "HEAD" || ref === commit))
        return { kind, commit };
    } catch {
      /* The PR commit or its base may not exist in this checkout. */
    }
  }
}

type Input = { path?: string; query?: string; offset?: number };
interface Tool {
  name: (typeof sourceToolNames)[number];
  label: string;
  description: string;
  parameters: object;
  execute(
    id: string,
    input: Input,
    signal?: AbortSignal,
  ): Promise<{ content: { type: "text"; text: string }[]; details: {} }>;
}

function relative(input: unknown) {
  if (input === undefined || input === "." || input === "") return "";
  if (
    typeof input !== "string" ||
    input.length > 4096 ||
    /[\x00-\x1f\\:]/.test(input)
  )
    throw Error("Use a repository-relative path.");
  const path = input.replace(/^\.\//, "").replace(/\/$/, "");
  if (
    path
      .split("/")
      .some((p) => ["", "..", ".", ".git"].includes(p.toLowerCase()))
  )
    throw Error("Use a repository-relative path.");
  return path;
}

export function sourceTools(root: string, commit: string): Tool[] {
  if (!root || !sha.test(commit)) throw Error("Missing review snapshot.");
  const path = {
    type: "string",
    description: "Repository-relative file or directory.",
  };
  const query = { type: "string", minLength: 1, maxLength: 512 };
  function tool(
    name: Tool["name"],
    description: string,
    properties: object,
    required: string[],
    read: (
      input: Input,
      git: (...args: string[]) => Promise<string>,
    ) => Promise<string>,
  ): Tool {
    return {
      name,
      label: name,
      description,
      parameters: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
      async execute(_, input, signal) {
        const git = async (...args: string[]) => {
          try {
            const { stdout } = await run("git", [...options, ...args], {
              cwd: root,
              env: localGitEnv(),
              timeout: 12000,
              signal,
              maxBuffer: args[0] === "ls-tree" ? 32_000_000 : 2_000_000,
              encoding: "utf8",
            });
            return stdout;
          } catch (e: any) {
            if (args[0] === "grep" && e.code === 1) return "";
            throw Error(
              "Cannot read this snapshot path or result too large. Narrow the search.",
            );
          }
        };
        const text = await read({ ...input, path: relative(input.path) }, git);
        return {
          content: [
            {
              type: "text",
              text:
                text.length > 24000
                  ? text.slice(0, 24000) + "\n[truncated]"
                  : text || "(empty)",
            },
          ],
          details: {},
        };
      },
    };
  }
  return [
    tool(
      "repo_read",
      "Read up to 250 lines of one committed file. Offset starts at line 1.",
      { path, offset: { type: "integer", minimum: 1 } },
      ["path"],
      async ({ path, offset = 1 }, git) => {
        if (!path || !Number.isSafeInteger(offset) || offset < 1)
          throw Error("Choose a file and line.");
        const text = await git("cat-file", "blob", commit + ":" + path);
        if (text.includes("\0")) throw Error("Binary file.");
        return text
          .split("\n")
          .slice(offset - 1, offset + 249)
          .map((s, i) => offset + i + ": " + s)
          .join("\n");
      },
    ),
    tool(
      "repo_list",
      "List a committed directory. Pass query to find paths containing a substring recursively.",
      { path, query },
      [],
      async ({ path, query }, git) => {
        const tree = path ? commit + ":" + path : commit;
        const result = await git(
          "ls-tree",
          "--name-only",
          ...(query ? ["-r"] : []),
          tree,
        );
        if (!query) return result;
        const match = query.toLowerCase();
        return result
          .split("\n")
          .filter((p) => p.toLowerCase().includes(match))
          .join("\n");
      },
    ),
    tool(
      "repo_search",
      "Search committed text for a literal string, optionally under a file or directory.",
      { path, query },
      ["query"],
      async ({ path, query }, git) => {
        if (!query || query.length > 512 || /[\x00\r\n]/.test(query))
          throw Error("Choose a single line to search.");
        const output = await git(
          "grep",
          "-I",
          "-n",
          "-F",
          "--no-color",
          "--no-textconv",
          "-e",
          query,
          commit,
          "--",
          ...(path ? [path] : []),
        );
        return output
          .split("\n")
          .map((line) =>
            line.startsWith(commit + ":")
              ? line.slice(commit.length + 1)
              : line,
          )
          .join("\n");
      },
    ),
  ];
}

// Use distinct names so that a missing extension cannot enable Pi's built-in
// tools. The daemon supplies a fixed allowlist and disables auto-discovery.
export default function reviewSourceExtension(pi: {
  registerTool(tool: Tool): void;
}) {
  for (const tool of sourceTools(
    process.env.WORKGRAPHD_REVIEW_REPO!,
    process.env.WORKGRAPHD_REVIEW_COMMIT!,
  ))
    pi.registerTool(tool);
}
