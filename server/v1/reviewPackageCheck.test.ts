import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scratch, type Scratch } from "../testStore.ts";
import { reviewPackageCheck } from "./reviewPackageCheck.ts";

describe("verification for review edits", () => {
  let box: Scratch, root: string;
  beforeEach(() => {
    box = scratch();
    root = box.repo("monorepo");
  });
  afterEach(() => box.cleanup());

  function write(file: string, contents = "") {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  function pkg(dir: string, name: string, test = "node --test") {
    write(dir + "/package.json", JSON.stringify({ name, scripts: { test } }));
  }
  function rush() {
    write("rush.json", "{}");
    write("common/scripts/install-run-rush.js");
    write("common/scripts/install-run-rushx.js");
  }
  const docs = "packages/docs";
  const kit = "packages/docs-kit";
  const check = (...files: string[]) => reviewPackageCheck(root, files);

  it("runs every affected Rush test once and builds its dependencies", async () => {
    rush();
    pkg(docs, "@example/docs");
    pkg(kit, "@example/kit");
    const result = await check(
      kit + "/lint/accept.txt",
      docs + "/src/page.mdx",
      docs + "/src/other.mdx",
    );
    expect(result).toEqual({
      from: "changed packages",
      setup:
        (process.platform === "darwin"
          ? "SHARP_IGNORE_GLOBAL_LIBVIPS=1 "
          : "") +
        "node common/scripts/install-run-rush.js install --to @example/docs --to @example/kit",
      command:
        "(test -d packages/docs/node_modules && test -d packages/docs-kit/node_modules || " +
        (process.platform === "darwin"
          ? "SHARP_IGNORE_GLOBAL_LIBVIPS=1 "
          : "") +
        "node common/scripts/install-run-rush.js install --to @example/docs --to @example/kit) && " +
        "node common/scripts/install-run-rush.js build --to-except @example/docs --to-except @example/kit && (cd packages/docs && node ../../common/scripts/install-run-rushx.js test) && (cd packages/docs-kit && node ../../common/scripts/install-run-rushx.js test)",
    });
  });

  it("keeps independent npm installs and tests in their package directories", async () => {
    const dir = ".github/actions/check-links";
    pkg(dir, "links");
    write(dir + "/package-lock.json");
    expect(await check(dir + "/src/test.js")).toEqual({
      from: "changed packages",
      setup: "(cd .github/actions/check-links && npm ci)",
      command:
        "(cd .github/actions/check-links && (test -f node_modules/.package-lock.json || npm ci) && npm test)",
    });
  });

  it("prepares every package on a fresh edit, and reuses setup in a base checkout", async () => {
    const links = ".github/actions/check-links";
    rush();
    pkg(docs, "@example/docs");
    pkg(kit, "@example/kit");
    pkg(links, "links");
    write(links + "/package-lock.json", "{}");
    const result = await check(
      docs + "/guide.md",
      kit + "/lib.ts",
      links + "/index.js",
    );
    expect(result).not.toBeNull();
    // Simulate the two package managers. Fail a build or test with missing
    // dependencies, or a repeated install on the already prepared base.
    for (const tool of ["node", "npm"]) {
      write(
        tool,
        `#!/bin/sh
set -eu
case "$*" in
  *"install --to @example/docs --to @example/kit")
    mkdir packages/docs/node_modules packages/docs-kit/node_modules ;;
  *"build --to-except "*)
    test -d packages/docs/node_modules && test -d packages/docs-kit/node_modules ;;
  ci)
    mkdir node_modules
    touch node_modules/.package-lock.json ;;
  *test)
    test -d node_modules
    basename "$PWD" ;;
  *) exit 4 ;;
esac`,
      );
      fs.chmodSync(path.join(root, tool), 0o700);
    }
    const run = (command: string) =>
      execFileSync("/bin/sh", ["-ec", command], {
        cwd: root,
        env: { PATH: root + ":/usr/bin:/bin" },
        encoding: "utf8",
      });
    const expected = "check-links\ndocs\ndocs-kit\n";
    expect(run(result!.command)).toBe(expected);
    // Installing the Rush projects alone does not prepare an independent
    // npm package, even when all of them are in the same repository.
    fs.rmSync(path.join(root, links, "node_modules"), { recursive: true });
    expect(run(result!.command)).toBe(expected);
    for (const dir of [docs, kit, links]) {
      fs.rmSync(path.join(root, dir, "node_modules"), { recursive: true });
    }
    run(result!.setup!);
    expect(run(result!.command)).toBe(expected);
  });

  it("runs plain Jest with mock-fs in band without altering other scripts", async () => {
    write(docs + "/package-lock.json", "{}");
    for (const [test, usesMockFs, inBand] of [
      ["NODE_OPTIONS=--experimental-vm-modules npx jest", true, true],
      ["jest", true, true],
      ["npx jest", false, false],
      ["node --test", true, false],
      ["jest --maxWorkers 2", true, false],
      ["jest && node done.js", true, false],
    ] as const) {
      write(
        docs + "/package.json",
        JSON.stringify({
          scripts: { test },
          devDependencies: usesMockFs ? { "mock-fs": "^5" } : {},
        }),
      );
      const result = await check(docs + "/src/index.ts");
      expect(
        result?.command.endsWith(
          inBand ? "npm test -- --runInBand)" : "npm test)",
        ),
      ).toBe(true);
    }
  });

  it("requires a usable check for the nearest package of every changed file", async () => {
    pkg(docs, "docs");
    expect(await check(docs + "/guide.md")).toBeNull();
    write(docs + "/package-lock.json");
    pkg(docs + "/demo", "demo", "echo no test specified");
    write(docs + "/demo/package-lock.json");
    for (const file of [
      "README.md",
      "unknown/file",
      docs + "/demo/file",
      docs + "/package.json",
      docs + "/package-lock.json",
      docs + "/../other",
      docs + "//test",
      docs + "/node_modules/child/src",
      "/absolute/file",
    ]) {
      expect(await check(docs + "/file", file), file).toBeNull();
    }
    expect(await check()).toBeNull();
  });

  it("refuses linked directories or manifests and shell syntax in any command argument", async () => {
    rush();
    pkg(docs, "docs");
    fs.symlinkSync(docs, path.join(root, "linked"));
    expect(await check("linked/guide.md")).toBeNull();
    fs.symlinkSync(
      "docs/package.json",
      path.join(root, "packages/package.json"),
    );
    expect(await check("packages/file.md")).toBeNull();
    pkg("dir;echo", "demo");
    expect(await check("dir;echo/page")).toBeNull();
    for (const name of [
      "--help",
      "x;y",
      "x && echo",
      "$(echo x)",
      "@foo/bar\nsetup",
    ]) {
      pkg(kit, name);
      expect(await check(kit + "/file")).toBeNull();
    }
  });
});
