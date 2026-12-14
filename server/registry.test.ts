import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectIdFor, Registry } from "./registry.ts";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-registry-"));
  file = path.join(dir, "nested", "registry.json");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("projectIdFor", () => {
  it("is stable for the same path", () => {
    expect(projectIdFor("/Users/x/dev/repo")).toBe(
      projectIdFor("/Users/x/dev/repo"),
    );
  });

  it("is filesystem- and URL-safe", () => {
    expect(projectIdFor("/Users/x/dev/My Repo (v2)")).toMatch(/^[a-z0-9-]+$/);
  });

  it("keeps the path readable in the id", () => {
    expect(projectIdFor("/Users/x/dev/pi-workgraph")).toContain("pi-workgraph");
  });

  it("distinguishes paths that slug identically", () => {
    expect(projectIdFor("/a/b-c")).not.toBe(projectIdFor("/a/b/c"));
  });

  it("survives a path with no usable characters", () => {
    expect(projectIdFor("///")).toMatch(/^project-[a-f0-9]{8}$/);
  });
});

describe("Registry", () => {
  it("starts empty when the file does not exist", async () => {
    const registry = new Registry(file);
    await registry.load();
    expect(registry.list()).toEqual([]);
  });

  it("creates parent directories on the first write", async () => {
    const registry = new Registry(file);
    await registry.load();
    await registry.add("/repos/alpha");
    await expect(fs.stat(file)).resolves.toBeTruthy();
  });

  it("round-trips through the file", async () => {
    const first = new Registry(file);
    await first.load();
    const entry = await first.add("/repos/alpha");

    const second = new Registry(file);
    await second.load();
    expect(second.list()).toEqual([
      { id: entry.id, name: "alpha", path: "/repos/alpha" },
    ]);
  });

  it("is idempotent when the same path is added twice", async () => {
    const registry = new Registry(file);
    await registry.load();
    const a = await registry.add("/repos/alpha");
    const b = await registry.add("/repos/alpha");
    expect(a.id).toBe(b.id);
    expect(registry.list()).toHaveLength(1);
  });

  it("removes an entry and reports whether it existed", async () => {
    const registry = new Registry(file);
    await registry.load();
    const entry = await registry.add("/repos/alpha");
    expect(await registry.remove(entry.id)).toBe(true);
    expect(await registry.remove(entry.id)).toBe(false);
    expect(registry.list()).toEqual([]);
  });

  it("leaves no temp files behind", async () => {
    const registry = new Registry(file);
    await registry.load();
    await registry.add("/repos/alpha");
    await registry.add("/repos/beta");
    const files = await fs.readdir(path.dirname(file));
    expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("starts empty rather than crashing on a corrupt file", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "{ not json", "utf8");
    const registry = new Registry(file);
    await registry.load();
    expect(registry.list()).toEqual([]);
  });

  it("skips malformed entries but keeps the good ones", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: [{ nonsense: true }, { path: "/repos/good" }],
      }),
      "utf8",
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.list().map((e) => e.path)).toEqual(["/repos/good"]);
  });

  it("does not lose writes issued back to back", async () => {
    const registry = new Registry(file);
    await registry.load();
    await Promise.all([
      registry.add("/repos/a"),
      registry.add("/repos/b"),
      registry.add("/repos/c"),
    ]);
    const reload = new Registry(file);
    await reload.load();
    expect(reload.list()).toHaveLength(3);
  });
});

describe("global workgraph defaults", () => {
  it("starts empty", async () => {
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getDefaults()).toEqual({});
  });

  it("round-trips through the file", async () => {
    const first = new Registry(file);
    await first.load();
    await first.setDefaults({
      pollMs: 5_000,
      subagentsExecutor: {
        enabled: true,
        routes: { reviewed: { implementer: "worker" } },
      },
    });

    const second = new Registry(file);
    await second.load();
    expect(second.getDefaults()).toEqual({
      pollMs: 5_000,
      subagentsExecutor: {
        enabled: true,
        routes: { reviewed: { implementer: "worker" } },
      },
    });
  });

  it("survives alongside projects in one file", async () => {
    const first = new Registry(file);
    await first.load();
    await first.add("/repos/alpha");
    await first.setDefaults({ pollMs: 1_000 });

    const second = new Registry(file);
    await second.load();
    expect(second.list()).toHaveLength(1);
    expect(second.getDefaults()).toEqual({ pollMs: 1_000 });
  });

  it("does not lose defaults when a project is added afterwards", async () => {
    const registry = new Registry(file);
    await registry.load();
    await registry.setDefaults({ pollMs: 1_000 });
    await registry.add("/repos/alpha");

    const reload = new Registry(file);
    await reload.load();
    expect(reload.getDefaults()).toEqual({ pollMs: 1_000 });
  });

  /** v1 registries predate the key entirely — absent means "none yet". */
  it("migrates a v1 file with no workgraphDefaults key", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: [
          { id: "x", name: "alpha", path: "/repos/alpha", launchConfig: {} },
        ],
      }),
      "utf8",
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getDefaults()).toEqual({});
    expect(registry.list()).toHaveLength(1);
  });

  it("ignores a non-object workgraphDefaults value", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, projects: [], workgraphDefaults: "nope" }),
      "utf8",
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getDefaults()).toEqual({});
  });

  it("keeps defaults readable even when the projects array is malformed", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: "broken",
        workgraphDefaults: { pollMs: 7 },
      }),
      "utf8",
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.list()).toEqual([]);
    expect(registry.getDefaults()).toEqual({ pollMs: 7 });
  });
});

/**
 * Per-role models used to live in this file and be passed to every run, where
 * they outranked `workgraph.tiers` in Pi's settings. They are dropped on load
 * — but they were deliberate choices, so the file that held them is copied
 * aside first.
 */
describe("retiring per-role models from the stored defaults", () => {
  const legacy = {
    version: 1,
    projects: [],
    workgraphDefaults: {
      dispatch: true,
      subagentsExecutor: {
        enabled: true,
        routes: { reviewed: { implementer: "worker" } },
        options: {
          planner: { model: "anthropic/claude-fable-5", thinking: "high" },
          finalizer: {
            model: "openai-codex/gpt-6-astra",
            thinking: "xhigh",
            skills: ["commit", "pr"],
          },
        },
      },
    },
  };

  async function writeLegacy(): Promise<string> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const text = JSON.stringify(legacy, null, 2);
    await fs.writeFile(file, text, "utf8");
    return text;
  }

  async function backups(): Promise<string[]> {
    try {
      return await fs.readdir(path.join(path.dirname(file), "backups"));
    } catch {
      return [];
    }
  }

  it("drops models and thinking, keeps skills and everything else", async () => {
    await writeLegacy();
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getDefaults()).toEqual({
      dispatch: true,
      subagentsExecutor: {
        enabled: true,
        routes: { reviewed: { implementer: "worker" } },
        options: { finalizer: { skills: ["commit", "pr"] } },
      },
    });
  });

  it("copies the original file aside before rewriting it", async () => {
    const original = await writeLegacy();
    const registry = new Registry(file);
    await registry.load();

    const names = await backups();
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^registry-before-settings-tiers-.*\.json$/);
    expect(
      await fs.readFile(
        path.join(path.dirname(file), "backups", names[0]!),
        "utf8",
      ),
    ).toBe(original);
    expect(await fs.readFile(file, "utf8")).not.toContain("claude-fable-5");
  });

  it("does it once: a second start finds nothing left to retire", async () => {
    await writeLegacy();
    await new Registry(file).load();
    await new Registry(file).load();
    expect(await backups()).toHaveLength(1);
  });

  it("leaves a config with no models alone", async () => {
    const first = new Registry(file);
    await first.load();
    await first.setDefaults({
      subagentsExecutor: {
        enabled: true,
        options: { finalizer: { skills: ["pr"] } },
      },
    });
    await new Registry(file).load();
    expect(await backups()).toEqual([]);
  });

  // The API body is untrusted: a client still sending models must not be able
  // to put them back.
  it("refuses to store a model handed to setDefaults", async () => {
    const registry = new Registry(file);
    await registry.load();
    const saved = await registry.setDefaults({
      subagentsExecutor: {
        enabled: true,
        options: { planner: { model: "a/b", skills: ["x"] } } as never,
      },
    });
    expect(saved.subagentsExecutor?.options).toEqual({
      planner: { skills: ["x"] },
    });
  });
});

describe("projects rail layout", () => {
  /** What the registry stores and hands back: `collapsed` is always explicit. */
  const arrangement = {
    sections: [
      {
        id: "s1",
        name: "Work",
        projectIds: ["beta", "gamma"],
        collapsed: false,
      },
    ],
  };

  it("starts empty", async () => {
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getLayout()).toEqual({ sections: [] });
  });

  it("round-trips through the file", async () => {
    const first = new Registry(file);
    await first.load();
    await first.setLayout(arrangement);

    const second = new Registry(file);
    await second.load();
    expect(second.getLayout()).toEqual(arrangement);
  });

  it("survives alongside projects and defaults in one file", async () => {
    const first = new Registry(file);
    await first.load();
    await first.add("/repos/alpha");
    await first.setDefaults({ pollMs: 1_000 });
    await first.setLayout(arrangement);

    const second = new Registry(file);
    await second.load();
    expect(second.list()).toHaveLength(1);
    expect(second.getDefaults()).toEqual({ pollMs: 1_000 });
    expect(second.getLayout()).toEqual(arrangement);
  });

  it("hands out copies, so a caller cannot mutate the stored layout", async () => {
    const registry = new Registry(file);
    await registry.load();
    await registry.setLayout(arrangement);
    registry.getLayout().sections[0]?.projectIds.push("intruder");
    expect(registry.getLayout()).toEqual(arrangement);
  });

  /** Membership is a set, so the same one must always serialize the same. */
  it("stores a section's members in a canonical order", async () => {
    const registry = new Registry(file);
    await registry.load();
    await registry.setLayout({
      sections: [{ id: "s1", name: "Work", projectIds: ["gamma", "beta"] }],
    });
    expect(registry.getLayout().sections[0]?.projectIds).toEqual([
      "beta",
      "gamma",
    ]);
  });

  /** Registries written before sections existed have no key at all. */
  it("reads a file that predates the layout", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, projects: [{ path: "/repos/alpha" }] }),
      "utf8",
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getLayout()).toEqual({ sections: [] });
    expect(registry.list()).toHaveLength(1);
  });

  /**
   * The first cut of the layout stored the default group as an explicit
   * `ungrouped` list. Dropping the key loses nothing: those projects were
   * exactly the ones no section claimed, which is what puts them in the
   * default group now.
   */
  it("migrates a layout that still lists an ungrouped array", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: [],
        railLayout: {
          ungrouped: ["alpha", "delta"],
          sections: [{ id: "s1", name: "Work", projectIds: ["beta"] }],
        },
      }),
      "utf8",
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getLayout()).toEqual({
      sections: [
        { id: "s1", name: "Work", projectIds: ["beta"], collapsed: false },
      ],
    });
  });

  /** Layouts written before sections could fold load open, never hidden. */
  it("reads a section with no collapsed flag as open", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: [],
        railLayout: { sections: [{ id: "s1", name: "Work", projectIds: [] }] },
      }),
      "utf8",
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getLayout().sections[0]?.collapsed).toBe(false);
  });

  it("round-trips a folded section", async () => {
    const first = new Registry(file);
    await first.load();
    await first.setLayout({
      sections: [
        { id: "s1", name: "Work", projectIds: ["beta"], collapsed: true },
        { id: "s2", name: "Side", projectIds: [], collapsed: false },
      ],
    });

    const second = new Registry(file);
    await second.load();
    expect(second.getLayout().sections.map((s) => s.collapsed)).toEqual([
      true,
      false,
    ]);
  });

  it("normalizes a non-boolean collapsed value to open", async () => {
    const registry = new Registry(file);
    await registry.load();
    await registry.setLayout({
      sections: [
        { id: "s1", name: "Work", projectIds: [], collapsed: "yes" },
        { id: "s2", name: "Side", projectIds: [] },
      ],
    });
    expect(registry.getLayout().sections.map((s) => s.collapsed)).toEqual([
      false,
      false,
    ]);
  });

  it("drops garbage instead of failing the load", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: [],
        railLayout: {
          sections: [
            { name: "no id" },
            { id: "s1", projectIds: ["alpha", 7, "", null] },
            { id: "s2", projectIds: "not an array" },
            "nonsense",
          ],
        },
      }),
      "utf8",
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getLayout()).toEqual({
      sections: [
        { id: "s1", name: "", projectIds: ["alpha"], collapsed: false },
        { id: "s2", name: "", projectIds: [], collapsed: false },
      ],
    });
  });

  it("refuses to list one project in two sections", async () => {
    const registry = new Registry(file);
    await registry.load();
    await registry.setLayout({
      sections: [
        { id: "s1", name: "Work", projectIds: ["alpha", "alpha", "beta"] },
        { id: "s2", name: "Side", projectIds: ["alpha", "gamma"] },
        { id: "s1", name: "Duplicate id", projectIds: ["delta"] },
      ],
    });
    expect(registry.getLayout()).toEqual({
      sections: [
        {
          id: "s1",
          name: "Work",
          projectIds: ["alpha", "beta"],
          collapsed: false,
        },
        { id: "s2", name: "Side", projectIds: ["gamma"], collapsed: false },
      ],
    });
  });

  it("ignores a non-object layout value", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, projects: [], railLayout: "nope" }),
      "utf8",
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getLayout()).toEqual({ sections: [] });
  });

  it("does not lose the layout when a project is added afterwards", async () => {
    const registry = new Registry(file);
    await registry.load();
    await registry.setLayout(arrangement);
    await registry.add("/repos/alpha");

    const reload = new Registry(file);
    await reload.load();
    expect(reload.getLayout()).toEqual(arrangement);
  });
});

describe("the retired GitHub sync flag", () => {
  // Older versions kept a per-repo `githubPoll` switch for a background import
  // sweep. Nothing reads it now, so it must not ride along in the file forever.
  it("drops the flag on load, and from the file on the next write", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: [{ id: "a", name: "a", path: "/repo/a", githubPoll: true }],
      }),
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.get("a")).toEqual({ id: "a", name: "a", path: "/repo/a" });

    await registry.add("/repo/b");
    const onDisk = JSON.parse(await fs.readFile(file, "utf8")) as {
      projects: Record<string, unknown>[];
    };
    expect(
      onDisk.projects.map((project) => Object.keys(project).sort()),
    ).toEqual([
      ["id", "name", "path"],
      ["id", "name", "path"],
    ]);
  });
});

describe("the board's steps", () => {
  const stored = {
    deliver: { extra: "Wait for the bot.", timeoutMs: 120_000 },
    prReview: { skills: ["review"], extra: "" },
  };

  it("starts with none stored, which means every row is its default", async () => {
    const reg = new Registry(file);
    await reg.load();
    expect(reg.getSteps()).toEqual({});
  });

  it("saves steps and the launch config in one file", async () => {
    const reg = new Registry(file);
    await reg.load();
    await reg.add("/tmp/keep-me");
    await reg.setSteps(stored, {
      subagentsExecutor: {
        enabled: true,
        options: { finalizer: { skills: ["commit", "pr"] } },
      },
      finalization: { instructions: "Open a PR", timeoutMs: 120_000 },
    });

    const again = new Registry(file);
    await again.load();
    expect(again.getSteps()).toEqual(stored);
    expect(again.getDefaults().finalization).toEqual({
      instructions: "Open a PR",
      timeoutMs: 120_000,
    });
    expect(again.getDefaults().subagentsExecutor?.options).toEqual({
      finalizer: { skills: ["commit", "pr"] },
    });
    expect(again.list()).toHaveLength(1);
  });

  it("does not lose steps when something else is saved afterwards", async () => {
    const reg = new Registry(file);
    await reg.load();
    await reg.setSteps(stored, {});
    await reg.setDefaults({ pollMs: 5_000 });
    await reg.add("/tmp/another");

    const again = new Registry(file);
    await again.load();
    expect(again.getSteps()).toEqual(stored);
  });

  it("reads a file that predates steps", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: [],
        workgraphDefaults: { finalization: { instructions: "Open a PR" } },
      }),
    );
    const reg = new Registry(file);
    await reg.load();
    expect(reg.getSteps()).toEqual({});
    expect(reg.getDefaults().finalization).toEqual({
      instructions: "Open a PR",
    });
  });

  it("drops a stored row it cannot read instead of failing the load", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: [{ path: "/tmp/still-here" }],
        steps: {
          deliver: "ship it",
          prReview: { extra: "Look closely" },
        },
      }),
    );
    const reg = new Registry(file);
    await reg.load();
    expect(reg.getSteps()).toEqual({
      prReview: { skills: [], extra: "Look closely" },
    });
    expect(reg.list()).toHaveLength(1);
  });
});

describe("saved checks", () => {
  it("round-trips a project's check and forgets it on null", async () => {
    const registry = new Registry(file);
    await registry.load();
    const entry = await registry.add("/repo/a");
    expect(registry.getCheck(entry.id)).toBeNull();

    await registry.setCheck(entry.id, {
      command: "bun test",
      setup: "bun install",
    });
    const reread = new Registry(file);
    await reread.load();
    expect(reread.getCheck(entry.id)).toEqual({
      command: "bun test",
      setup: "bun install",
    });
    // The project list is untouched by it.
    expect(reread.list()).toEqual([entry]);

    await reread.setCheck(entry.id, null);
    const cleared = new Registry(file);
    await cleared.load();
    expect(cleared.getCheck(entry.id)).toBeNull();
  });

  // Whatever is watched at that path later starts from its own files.
  it("forgets a project's check when the project is removed", async () => {
    const registry = new Registry(file);
    await registry.load();
    const entry = await registry.add("/repo/a");
    await registry.setCheck(entry.id, { command: "make test", setup: null });
    await registry.remove(entry.id);
    await registry.add("/repo/a");
    expect(registry.getCheck(entry.id)).toBeNull();
  });

  // A run is told what is stored, so nothing unusable may survive a load.
  it("drops stored checks that a save would refuse", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        projects: [],
        checks: {
          good: { command: " make test ", setup: "" },
          blank: { command: "  " },
          twoLines: { command: "a\nb" },
          wrong: "make test",
        },
      }),
    );
    const registry = new Registry(file);
    await registry.load();
    expect(registry.getCheck("good")).toEqual({
      command: "make test",
      setup: null,
    });
    for (const id of ["blank", "twoLines", "wrong"]) {
      expect(registry.getCheck(id)).toBeNull();
    }
  });
});
