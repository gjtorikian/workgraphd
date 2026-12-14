import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listPiSkills, packageDir, parseSkillFrontmatter } from "./piSkills.ts";

let home: string;
let saved: string | undefined;

async function skill(dir: string, frontmatter: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), `${frontmatter}\n# Body\n`);
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-skills-"));
  saved = process.env.PWUI_PI_HOME;
  process.env.PWUI_PI_HOME = home;
});

afterEach(async () => {
  if (saved === undefined) delete process.env.PWUI_PI_HOME;
  else process.env.PWUI_PI_HOME = saved;
  await fs.rm(home, { recursive: true, force: true });
});

describe("parseSkillFrontmatter", () => {
  it("reads name and description from the leading block", () => {
    expect(
      parseSkillFrontmatter(
        "---\nname: babysit\ndescription: Watch a PR until it is mergeable.\n---\n# Babysit\nname: not-this",
      ),
    ).toEqual({
      name: "babysit",
      description: "Watch a PR until it is mergeable.",
    });
  });

  it("strips quotes and ignores a block-scalar marker", () => {
    expect(
      parseSkillFrontmatter('---\nname: "pr"\ndescription: |\n  long\n---\n'),
    ).toEqual({ name: "pr", description: null });
  });

  it("finds nothing in a file with no frontmatter", () => {
    expect(parseSkillFrontmatter("# Just a heading\nname: x")).toEqual({
      name: null,
      description: null,
    });
  });
});

describe("listPiSkills", () => {
  it("is empty when Pi has no skill folders", async () => {
    expect(await listPiSkills()).toEqual([]);
  });

  it("lists the agent folder's skills, sorted, grouped folders included", async () => {
    await skill(
      path.join(home, "skills", "review"),
      "---\nname: review\ndescription: Reviews a pull request.\n---",
    );
    await skill(
      path.join(home, "skills", "work", "approve"),
      "---\nname: approve\n---",
    );
    // No frontmatter: the folder's name is the skill's name.
    await skill(path.join(home, "skills", "plain"), "# Plain");
    await fs.mkdir(path.join(home, "skills", "empty"), { recursive: true });

    expect(await listPiSkills()).toEqual([
      { name: "approve", description: null },
      { name: "plain", description: null },
      { name: "review", description: "Reviews a pull request." },
    ]);
  });

  it("adds the folders named under `skills` in Pi's settings", async () => {
    const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "pwui-plugin-"));
    try {
      await skill(
        path.join(elsewhere, "github", "babysit"),
        "---\nname: babysit\n---",
      );
      await skill(path.join(home, "local", "commit"), "---\nname: commit\n---");
      await fs.writeFile(
        path.join(home, "settings.json"),
        JSON.stringify({
          // Absolute, relative to the agent folder, and one that is gone.
          skills: [path.join(elsewhere, "github"), "local", "/no/such/place"],
        }),
      );
      expect((await listPiSkills()).map((s) => s.name)).toEqual([
        "babysit",
        "commit",
      ]);
    } finally {
      await fs.rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("keeps the first of two skills with one name", async () => {
    await skill(
      path.join(home, "skills", "a"),
      "---\nname: review\ndescription: first\n---",
    );
    await skill(
      path.join(home, "extra", "b"),
      "---\nname: review\ndescription: second\n---",
    );
    await fs.writeFile(
      path.join(home, "settings.json"),
      JSON.stringify({ skills: ["extra"] }),
    );
    expect(await listPiSkills()).toEqual([
      { name: "review", description: "first" },
    ]);
  });

  it("survives settings that do not parse", async () => {
    await skill(path.join(home, "skills", "pr"), "---\nname: pr\n---");
    await fs.writeFile(path.join(home, "settings.json"), "{ not json");
    expect((await listPiSkills()).map((s) => s.name)).toEqual(["pr"]);
  });
});

describe("packageDir", () => {
  it("finds an npm package under Pi's npm folder, whatever version is pinned", () => {
    expect(packageDir("npm:pi-tools")).toBe(
      path.join(home, "npm", "node_modules", "pi-tools"),
    );
    expect(packageDir("npm:@acme/pi-tools@1.2.3")).toBe(
      path.join(home, "npm", "node_modules", "@acme", "pi-tools"),
    );
  });

  it("finds a git package under Pi's git folder, by host and path", () => {
    const checkout = path.join(home, "git", "github.com", "acme", "tools");
    expect(packageDir("git:github.com/acme/tools")).toBe(checkout);
    expect(packageDir("git:github.com/acme/tools@v2")).toBe(checkout);
    expect(packageDir("https://github.com/acme/tools.git")).toBe(checkout);
    expect(packageDir("github:acme/tools")).toBe(checkout);
    expect(packageDir("git:git@github.com:acme/tools")).toBe(checkout);
  });

  it("uses a local package where it is", () => {
    expect(packageDir("/opt/pi/tools")).toBe("/opt/pi/tools");
    // Relative to the settings file, which is in Pi's agent directory.
    expect(packageDir("../shared/tools")).toBe(
      path.resolve(home, "../shared/tools"),
    );
    expect(packageDir("~/pi/tools")).toBe(
      path.join(os.homedir(), "pi", "tools"),
    );
  });

  it("has no folder for a source it cannot place", () => {
    expect(packageDir("builtin:web")).toBeNull();
    expect(packageDir("npm:../../etc")).toBeNull();
    expect(packageDir("git:github.com/only-an-owner")).toBeNull();
    expect(packageDir("git:github.com/acme/../../escape")).toBeNull();
    expect(packageDir("  ")).toBeNull();
  });
});

describe("listPiSkills, with packages", () => {
  const settings = (packages: unknown[]) =>
    fs.writeFile(
      path.join(home, "settings.json"),
      JSON.stringify({ packages }),
    );
  const manifest = async (dir: string, pi?: unknown) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "x", ...(pi === undefined ? {} : { pi }) }),
    );
  };
  const names = async () => (await listPiSkills()).map((s) => s.name);

  // The case that prompted this: a skill that exists only inside a package
  // Pi cloned, declared in that package's manifest.
  it("lists the skills a git package declares", async () => {
    const pkg = path.join(home, "git", "github.com", "acme", "ponytail");
    await manifest(pkg, {
      extensions: ["./pi-extension/index.js"],
      skills: ["./skills"],
    });
    await skill(
      path.join(pkg, "skills", "ponytail"),
      "---\nname: ponytail\ndescription: Keep it short.\n---",
    );
    await skill(path.join(pkg, "skills", "ponytail-review"), "---\n---");
    await settings(["git:github.com/acme/ponytail"]);
    expect(await listPiSkills()).toEqual([
      { name: "ponytail", description: "Keep it short." },
      { name: "ponytail-review", description: null },
    ]);
  });

  it("reads the conventional skills folder of a package that declares nothing", async () => {
    const pkg = path.join(home, "npm", "node_modules", "@acme", "pi-tools");
    await manifest(pkg);
    await skill(path.join(pkg, "skills", "lint"), "---\nname: lint\n---");
    await settings(["npm:@acme/pi-tools@1.0.0"]);
    expect(await names()).toEqual(["lint"]);
  });

  // A manifest is the whole list: a package that declares only an extension
  // gives Pi no skills, even with a skills folder sitting in it.
  it("lists nothing from a package whose manifest declares no skills", async () => {
    const pkg = path.join(home, "npm", "node_modules", "ext-only");
    await manifest(pkg, { extensions: ["./index.js"] });
    await skill(path.join(pkg, "skills", "stray"), "---\nname: stray\n---");
    await settings(["npm:ext-only"]);
    expect(await names()).toEqual([]);
  });

  it("reads a declared pattern or a single skill file from its folder", async () => {
    const pkg = path.join(home, "npm", "node_modules", "patterned");
    await manifest(pkg, {
      skills: ["./resources/*/skills", "./one/SKILL.md", "!./resources/old"],
    });
    await skill(
      path.join(pkg, "resources", "a", "skills", "alpha"),
      "---\nname: alpha\n---",
    );
    await skill(path.join(pkg, "one"), "---\nname: one\n---");
    await settings(["npm:patterned"]);
    expect(await names()).toEqual(["alpha", "one"]);
  });

  it("reads a local package from the path in settings", async () => {
    const pkg = path.join(home, "local", "mine");
    await skill(path.join(pkg, "skills", "mine"), "---\nname: mine\n---");
    await settings(["./local/mine"]);
    expect(await names()).toEqual(["mine"]);
  });

  it("leaves out a package whose skills are switched off in settings", async () => {
    for (const name of ["on", "off", "manual"]) {
      const pkg = path.join(home, "npm", "node_modules", name);
      await skill(path.join(pkg, "skills", name), `---\nname: ${name}\n---`);
    }
    await settings([
      { source: "npm:on" },
      { source: "npm:off", skills: [] },
      { source: "npm:manual", autoload: false },
    ]);
    expect(await names()).toEqual(["on"]);
  });

  it("is not bothered by a package that is listed but not installed", async () => {
    await skill(path.join(home, "skills", "pr"), "---\nname: pr\n---");
    await settings(["npm:never-installed", "git:github.com/acme/gone", 7]);
    expect(await names()).toEqual(["pr"]);
  });
});
