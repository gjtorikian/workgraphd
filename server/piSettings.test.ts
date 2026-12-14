import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  effectiveTier,
  piAgentDir,
  readExecutorPins,
  readProjectTiers,
  readUserTiers,
  userSettingsPath,
  userTiersLocation,
  userWorkgraphPath,
  writeUserTiers,
} from "./piSettings.ts";

let home: string;
let previous: string | undefined;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-pi-home-"));
  previous = process.env.PWUI_PI_HOME;
  process.env.PWUI_PI_HOME = home;
});

afterEach(async () => {
  if (previous === undefined) delete process.env.PWUI_PI_HOME;
  else process.env.PWUI_PI_HOME = previous;
  await fs.rm(home, { recursive: true, force: true });
});

async function writeSettings(value: unknown): Promise<void> {
  await fs.writeFile(userSettingsPath(), JSON.stringify(value), "utf8");
}

async function readSettings(): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(userSettingsPath(), "utf8"));
}

/** A `workgraph.json`: the block itself, with no `workgraph` key around it. */
async function writeWorkgraph(value: unknown): Promise<void> {
  await fs.writeFile(userWorkgraphPath(), JSON.stringify(value), "utf8");
}

async function readWorkgraph(): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(userWorkgraphPath(), "utf8"));
}

// Pi finds its agent directory from PI_CODING_AGENT_DIR; a board that looked
// only in ~/.pi/agent would read a different directory than the pi it starts.
describe("piAgentDir", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.PI_CODING_AGENT_DIR;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  });

  it("prefers this UI's own override", () => {
    process.env.PI_CODING_AGENT_DIR = "/somewhere/else";
    expect(piAgentDir()).toBe(home);
  });

  it("follows Pi's PI_CODING_AGENT_DIR, with ~ expanded", () => {
    delete process.env.PWUI_PI_HOME;
    process.env.PI_CODING_AGENT_DIR = "/opt/pi";
    expect(piAgentDir()).toBe("/opt/pi");
    process.env.PI_CODING_AGENT_DIR = "~/.dotfiles/pi";
    expect(piAgentDir()).toBe(path.join(os.homedir(), ".dotfiles", "pi"));
    process.env.PI_CODING_AGENT_DIR = "~";
    expect(piAgentDir()).toBe(os.homedir());
  });

  it("falls back to ~/.pi/agent when neither is set, or set empty", () => {
    delete process.env.PWUI_PI_HOME;
    delete process.env.PI_CODING_AGENT_DIR;
    expect(piAgentDir()).toBe(path.join(os.homedir(), ".pi", "agent"));
    process.env.PI_CODING_AGENT_DIR = "";
    expect(piAgentDir()).toBe(path.join(os.homedir(), ".pi", "agent"));
  });
});

describe("readUserTiers", () => {
  it("reads nothing from a missing file", async () => {
    expect(await readUserTiers()).toEqual({});
  });

  it("reads the workgraph.tiers block, bare strings included", async () => {
    await writeSettings({
      workgraph: {
        tiers: {
          planner: { model: "anthropic/claude-opus-*", thinking: "high" },
          implementer: "anthropic/claude-sonnet-*",
        },
      },
    });
    expect(await readUserTiers()).toEqual({
      planner: { model: "anthropic/claude-opus-*", thinking: "high" },
      implementer: { model: "anthropic/claude-sonnet-*" },
    });
  });

  // Display is tolerant: a typo in settings must not take the page down.
  it("reads nothing from a file that does not parse", async () => {
    await fs.writeFile(userSettingsPath(), "{ not json", "utf8");
    expect(await readUserTiers()).toEqual({});
  });

  it("reads tiers from the top level of a workgraph.json", async () => {
    await writeSettings({ theme: "nightowl" });
    await writeWorkgraph({
      tiers: {
        reviewer: { model: "anthropic/claude-opus-*", thinking: "high" },
      },
      subagentsExecutor: true,
    });
    expect(await readUserTiers()).toEqual({
      reviewer: { model: "anthropic/claude-opus-*", thinking: "high" },
    });
  });

  // `tiers` is one key of the block: the table in workgraph.json replaces the
  // one in settings.json whole, with no merge role by role.
  it("lets workgraph.json win over settings.json, as one whole table", async () => {
    await writeSettings({
      workgraph: { tiers: { planner: "settings/planner", reviewer: "s/r" } },
    });
    await writeWorkgraph({ tiers: { planner: "own/planner" } });
    expect(await readUserTiers()).toEqual({
      planner: { model: "own/planner" },
    });
  });

  it("falls back to settings.json when workgraph.json sets no usable table", async () => {
    await writeSettings({
      workgraph: { tiers: { planner: "settings/planner" } },
    });
    const fallback = { planner: { model: "settings/planner" } };
    await writeWorkgraph({ planApproval: "auto" });
    expect(await readUserTiers()).toEqual(fallback);
    await writeWorkgraph({ tiers: {} });
    expect(await readUserTiers()).toEqual(fallback);
    await fs.writeFile(userWorkgraphPath(), "{ not json", "utf8");
    expect(await readUserTiers()).toEqual(fallback);
  });

  // The settings.json shape pasted into workgraph.json: pi-workgraph reports
  // the key and does not read it, so neither does this.
  it("does not read a workgraph key inside workgraph.json", async () => {
    await writeWorkgraph({ workgraph: { tiers: { planner: "pasted/model" } } });
    expect(await readUserTiers()).toEqual({});
  });
});

describe("userTiersLocation", () => {
  it("is settings.json while there is no workgraph.json", async () => {
    expect(await userTiersLocation()).toEqual({
      file: userSettingsPath(),
      key: "workgraph.tiers",
    });
  });

  it("is workgraph.json once that file exists, tiers in it or not", async () => {
    await writeWorkgraph({ subagentsExecutor: true });
    expect(await userTiersLocation()).toEqual({
      file: userWorkgraphPath(),
      key: "tiers",
    });
  });
});

describe("writeUserTiers", () => {
  it("replaces only workgraph.tiers and keeps every other key", async () => {
    await writeSettings({
      defaultModel: "claude-fable-5-2",
      packages: ["npm:pi-subagents"],
      workgraph: {
        tiers: { planner: { model: "old/model" } },
        executors: { planner: "in-session" },
        subagentsExecutor: true,
      },
    });
    await writeUserTiers({
      reviewer: { model: "anthropic/claude-opus-*", thinking: "high" },
    });
    expect(await readSettings()).toEqual({
      defaultModel: "claude-fable-5-2",
      packages: ["npm:pi-subagents"],
      workgraph: {
        tiers: {
          reviewer: { model: "anthropic/claude-opus-*", thinking: "high" },
        },
        executors: { planner: "in-session" },
        subagentsExecutor: true,
      },
    });
  });

  it("creates the file when there is none", async () => {
    await writeUserTiers({ planner: { model: "a/b" } });
    expect(await readSettings()).toEqual({
      workgraph: { tiers: { planner: { model: "a/b" } } },
    });
  });

  // Clearing the last row leaves the file as if tiers had never been set.
  it("removes the key instead of writing an empty table", async () => {
    await writeSettings({
      theme: "nightowl",
      workgraph: { tiers: { planner: { model: "a/b" } } },
    });
    await writeUserTiers({});
    expect(await readSettings()).toEqual({ theme: "nightowl" });
  });

  it("keeps the rest of the workgraph block when the table empties", async () => {
    await writeSettings({
      workgraph: { tiers: { planner: "a/b" }, planApproval: "auto" },
    });
    await writeUserTiers({});
    expect(await readSettings()).toEqual({
      workgraph: { planApproval: "auto" },
    });
  });

  // This file is the user's whole Pi configuration. Overwriting one that does
  // not parse would destroy it.
  it("refuses to write on top of a file that does not parse", async () => {
    await fs.writeFile(userSettingsPath(), "{ not json", "utf8");
    await expect(
      writeUserTiers({ planner: { model: "a/b" } }),
    ).rejects.toMatchObject({ status: 500 });
    expect(await fs.readFile(userSettingsPath(), "utf8")).toBe("{ not json");
  });

  it("answers 400 for an invalid table and writes nothing", async () => {
    await writeSettings({ theme: "nightowl" });
    await expect(
      writeUserTiers({ planner: { model: "", thinking: "high" } }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await readSettings()).toEqual({ theme: "nightowl" });
  });

  // A table written to settings.json would lose to the one in workgraph.json,
  // so the save would change nothing a run sees.
  it("saves into workgraph.json when that file exists, and leaves settings.json alone", async () => {
    const settingsText = JSON.stringify({ theme: "nightowl", packages: ["a"] });
    await fs.writeFile(userSettingsPath(), settingsText, "utf8");
    await writeWorkgraph({
      tiers: { planner: { model: "old/model" } },
      executors: { planner: "in-session" },
      subagentsExecutor: true,
    });
    await writeUserTiers({
      reviewer: { model: "anthropic/claude-opus-*", thinking: "high" },
    });
    expect(await readWorkgraph()).toEqual({
      tiers: {
        reviewer: { model: "anthropic/claude-opus-*", thinking: "high" },
      },
      executors: { planner: "in-session" },
      subagentsExecutor: true,
    });
    expect(await fs.readFile(userSettingsPath(), "utf8")).toBe(settingsText);
    expect(await readUserTiers()).toEqual({
      reviewer: { model: "anthropic/claude-opus-*", thinking: "high" },
    });
  });

  it("saves into a workgraph.json that has no tiers yet", async () => {
    await writeWorkgraph({ subagentsExecutor: true });
    await writeUserTiers({ planner: { model: "a/b" } });
    expect(await readWorkgraph()).toEqual({
      subagentsExecutor: true,
      tiers: { planner: { model: "a/b" } },
    });
    await expect(fs.access(userSettingsPath())).rejects.toThrow();
  });

  // Otherwise the table left in settings.json takes over the moment
  // workgraph.json stops setting one, and the cleared table comes back.
  it("clears the table in both files", async () => {
    await writeSettings({
      theme: "nightowl",
      workgraph: { tiers: { planner: "settings/planner" }, store: "central" },
    });
    await writeWorkgraph({
      tiers: { planner: "own/planner" },
      subagentsExecutor: true,
    });
    await writeUserTiers({});
    expect(await readWorkgraph()).toEqual({ subagentsExecutor: true });
    expect(await readSettings()).toEqual({
      theme: "nightowl",
      workgraph: { store: "central" },
    });
    expect(await readUserTiers()).toEqual({});
  });

  it("leaves a shadowed table in settings.json alone on an ordinary save", async () => {
    const settingsText = JSON.stringify({
      workgraph: { tiers: { planner: "settings/planner" } },
    });
    await fs.writeFile(userSettingsPath(), settingsText, "utf8");
    await writeWorkgraph({ tiers: { planner: "own/planner" } });
    await writeUserTiers({ planner: { model: "new/planner" } });
    expect(await fs.readFile(userSettingsPath(), "utf8")).toBe(settingsText);
  });

  it("refuses to write on top of a workgraph.json that does not parse", async () => {
    const settingsText = JSON.stringify({ theme: "nightowl" });
    await fs.writeFile(userSettingsPath(), settingsText, "utf8");
    await fs.writeFile(userWorkgraphPath(), "{ not json", "utf8");
    await expect(
      writeUserTiers({ planner: { model: "a/b" } }),
    ).rejects.toMatchObject({ status: 500 });
    expect(await fs.readFile(userWorkgraphPath(), "utf8")).toBe("{ not json");
    expect(await fs.readFile(userSettingsPath(), "utf8")).toBe(settingsText);
  });

  it("writes through a symlinked workgraph.json instead of replacing it", async () => {
    const real = path.join(home, "host-workgraph.json");
    await fs.writeFile(
      real,
      JSON.stringify({ subagentsExecutor: true }),
      "utf8",
    );
    await fs.symlink(real, userWorkgraphPath());
    await writeUserTiers({ planner: { model: "a/b" } });
    expect((await fs.lstat(userWorkgraphPath())).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await fs.readFile(real, "utf8"))).toEqual({
      subagentsExecutor: true,
      tiers: { planner: { model: "a/b" } },
    });
  });

  // ~/.pi/agent/settings.json is a symlink into a dotfiles repo here. A rename
  // onto the link path would replace the link with a regular file.
  it("writes through a symlink instead of replacing it", async () => {
    const real = path.join(home, "dotfiles-settings.json");
    await fs.writeFile(real, JSON.stringify({ theme: "nightowl" }), "utf8");
    await fs.symlink(real, userSettingsPath());
    await writeUserTiers({ planner: { model: "a/b" } });
    expect((await fs.lstat(userSettingsPath())).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await fs.readFile(real, "utf8"))).toEqual({
      theme: "nightowl",
      workgraph: { tiers: { planner: { model: "a/b" } } },
    });
  });
});

describe("effectiveTier", () => {
  async function repoWith(tiers: unknown): Promise<string> {
    const repo = await fs.mkdtemp(path.join(home, "repo-"));
    await fs.mkdir(path.join(repo, ".pi"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".pi", "settings.json"),
      JSON.stringify({ workgraph: { tiers } }),
      "utf8",
    );
    return repo;
  }

  it("prefers the repo's own settings file over the machine-level one", async () => {
    await writeSettings({ workgraph: { tiers: { planner: "global/model" } } });
    const repo = await repoWith({ planner: "repo/model" });
    expect(await effectiveTier(repo, "planner")).toEqual({
      model: "repo/model",
    });
  });

  // pi-workgraph picks one whole table; it does not merge role by role. A
  // repo table without a planner means the planner is untiered in that repo.
  it("does not fall back role by role once the repo has a table", async () => {
    await writeSettings({ workgraph: { tiers: { planner: "global/model" } } });
    const repo = await repoWith({ reviewer: "repo/reviewer" });
    expect(await effectiveTier(repo, "planner")).toBeNull();
  });

  it("uses the machine-level table for a repo without one", async () => {
    await writeSettings({ workgraph: { tiers: { planner: "global/model" } } });
    const repo = await fs.mkdtemp(path.join(home, "plain-"));
    expect(await effectiveTier(repo, "planner")).toEqual({
      model: "global/model",
    });
  });

  it("answers null for a role nobody tiers", async () => {
    expect(await effectiveTier(home, "planner")).toBeNull();
  });

  it("reads the machine-level table from workgraph.json", async () => {
    await writeWorkgraph({ tiers: { reviewer: "own/reviewer" } });
    const repo = await fs.mkdtemp(path.join(home, "plain-"));
    expect(await effectiveTier(repo, "reviewer")).toEqual({
      model: "own/reviewer",
    });
  });

  it("reads a repo's table from its .pi/workgraph.json, ahead of its settings.json", async () => {
    await writeWorkgraph({ tiers: { planner: "global/model" } });
    const repo = await repoWith({ planner: "repo/settings" });
    await fs.writeFile(
      path.join(repo, ".pi", "workgraph.json"),
      JSON.stringify({ tiers: { planner: "repo/own" } }),
      "utf8",
    );
    expect(await readProjectTiers(repo)).toEqual({
      planner: { model: "repo/own" },
    });
    expect(await effectiveTier(repo, "planner")).toEqual({ model: "repo/own" });
  });
});

// pi-workgraph merges `executors` role by role across its four files; every
// other key is taken whole from the first place that sets it.
describe("readExecutorPins", () => {
  async function repoFiles(files: {
    settings?: unknown;
    own?: unknown;
  }): Promise<string> {
    const repo = await fs.mkdtemp(path.join(home, "repo-"));
    await fs.mkdir(path.join(repo, ".pi"));
    if (files.settings !== undefined)
      await fs.writeFile(
        path.join(repo, ".pi", "settings.json"),
        JSON.stringify(files.settings),
        "utf8",
      );
    if (files.own !== undefined)
      await fs.writeFile(
        path.join(repo, ".pi", "workgraph.json"),
        JSON.stringify(files.own),
        "utf8",
      );
    return repo;
  }

  it("reads no pins when no file sets them", async () => {
    expect(await readExecutorPins(await repoFiles({}))).toEqual({});
  });

  it("reads the machine's pins from workgraph.json", async () => {
    await writeWorkgraph({
      executors: { planner: "in-session", implementer: "pi-subagents" },
    });
    expect(await readExecutorPins(await repoFiles({}))).toEqual({
      planner: "in-session",
      implementer: "pi-subagents",
    });
  });

  it("merges the four files role by role, the repo's own file last", async () => {
    await writeSettings({
      workgraph: {
        executors: { planner: "a", implementer: "a", reviewer: "a" },
      },
    });
    await writeWorkgraph({ executors: { implementer: "b", reviewer: "b" } });
    const repo = await repoFiles({
      settings: { workgraph: { executors: { reviewer: "c", revision: "c" } } },
      own: { executors: { revision: "d" } },
    });
    expect(await readExecutorPins(repo)).toEqual({
      planner: "a",
      implementer: "b",
      reviewer: "c",
      revision: "d",
    });
  });

  it("drops a pin that is not a name", async () => {
    await writeWorkgraph({
      executors: { planner: "  in-session  ", implementer: "", reviewer: 3 },
    });
    expect(await readExecutorPins(await repoFiles({}))).toEqual({
      planner: "in-session",
    });
  });

  it("reads no pins from a file that does not parse", async () => {
    await fs.writeFile(userWorkgraphPath(), "{ not json", "utf8");
    expect(await readExecutorPins(await repoFiles({}))).toEqual({});
  });
});
