import fs from "node:fs/promises";
import path from "node:path";
import {
  cleanCheck,
  detectCheck,
  type DetectedCheck,
} from "../../shared/check.ts";

// The PR supplies paths, never shell fragments. Only use a package manager's
// fixed test entry point from the detached checkout. Do not follow symlinks.
async function exists(root: string, file: string) {
  try {
    let current = root;
    const parts = file.split("/");
    for (const [i, part] of parts.entries()) {
      current = path.join(current, part);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw Error("Linked package path");
      if (i === parts.length - 1) return stat.isFile();
      if (!stat.isDirectory()) return false;
    }
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function read(root: string, file: string) {
  const full = path.join(root, file);
  if ((await fs.stat(full)).size > 1024 * 1024) throw Error("Large manifest");
  return fs.readFile(full, "utf8");
}

// launchd doesn't load interactive shell shims. Use only a literal, already
// installed version. Never evaluate a repository's mise configuration.
async function nodePath(root: string) {
  if (!process.env.HOME || !(await exists(root, ".mise.toml"))) return "";
  const version = /^node\s*=\s*["'](\d+\.\d+\.\d+)["']\s*$/m.exec(
    await read(root, ".mise.toml"),
  )?.[1];
  if (!version) return "";
  const bin = ".local/share/mise/installs/node/" + version + "/bin";
  if (
    !(await fs
      .access(path.join(process.env.HOME, bin, "node"), fs.constants.X_OK)
      .then(
        () => true,
        () => false,
      ))
  )
    return "";
  return 'export PATH="$HOME/' + bin + ':$PATH" && ';
}

/** The scripts that prove a change in one package, in run order. Null when
 * the package has no usable script. */
export type PickScripts = (
  manifest: unknown,
  dir: string,
) => readonly string[] | null;

// A script name becomes a command argument. Permit plain names only.
const SCRIPT = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,63}$/;

const testOnly: PickScripts = (manifest) =>
  detectCheck({ files: new Set(), packageJson: manifest }) ? ["test"] : null;

// Select the nearest package for every changed file, or ask for a check.
// A passing test from just one side of a mixed PR is insufficient.
export function reviewPackageCheck(
  root: string,
  files: readonly string[],
): Promise<DetectedCheck | null> {
  return packageCheck(root, files, testOnly);
}

// Build one command that runs the picked scripts in every affected package.
// `build` adds the Rush build of the dependencies. Tests and type checks
// need it. A lint or a format check does not. The function form gives its
// answer after every package has its scripts.
export async function packageCheck(
  root: string,
  files: readonly string[],
  pick: PickScripts,
  { build = true }: { build?: boolean | (() => boolean) } = {},
): Promise<DetectedCheck | null> {
  try {
    if (!files.length || files.length > 200) return null;
    const packages = new Set<string>();
    const manifests = new Map<string, boolean>();
    for (const file of files) {
      const parts = file.split("/");
      if (
        parts.length < 2 ||
        parts.length > 40 ||
        file.length > 1024 ||
        parts.some(
          (p) =>
            !p ||
            p === "." ||
            p === ".." ||
            p === ".git" ||
            p === "node_modules",
        )
      )
        return null;
      const name = parts.pop()!;
      if (
        /^(?:package(?:-lock)?\.json|rush\.json|install-run-rushx?\.js|\.mise\.toml)$/.test(
          name,
        )
      )
        return null;
      let found = false;
      while (parts.length) {
        const dir = parts.join("/");
        if (!manifests.has(dir))
          manifests.set(dir, await exists(root, dir + "/package.json"));
        if (manifests.get(dir)) {
          if (
            !parts.every((p) =>
              /^(?:\.github|[A-Za-z0-9_][A-Za-z0-9_.-]*)$/.test(p),
            )
          )
            return null;
          packages.add(dir);
          found = true;
          break;
        }
        parts.pop();
      }
      if (!found || packages.size > 16) return null;
    }

    const rush =
      (await exists(root, "rush.json")) &&
      (await exists(root, "common/scripts/install-run-rush.js")) &&
      (await exists(root, "common/scripts/install-run-rushx.js"));
    const projects = new Map<string, string>();
    const setup: string[] = [],
      tests: string[] = [];
    for (const dir of [...packages].sort()) {
      const manifest = JSON.parse(await read(root, dir + "/package.json"));
      const scripts = pick(manifest, dir);
      if (
        !scripts?.length ||
        scripts.some(
          (name) =>
            !SCRIPT.test(name) ||
            !Object.hasOwn(manifest?.scripts ?? {}, name) ||
            typeof manifest.scripts[name] !== "string",
        )
      )
        return null;
      if (await exists(root, dir + "/package-lock.json")) {
        setup.push("(cd " + dir + " && npm ci)");
        // mock-fs can hide Jest's worker module during a suite. Keep every
        // test, but avoid the worker pool for plain Jest scripts using it.
        // Never append flags to a compound script or override supplied flags.
        const serialJest =
          scripts.includes("test") &&
          (manifest.devDependencies?.["mock-fs"] ||
            manifest.dependencies?.["mock-fs"]) &&
          typeof manifest.scripts?.test === "string" &&
          /^(?:NODE_OPTIONS=--experimental-vm-modules[ \t]+)?(?:npx[ \t]+)?jest$/.test(
            manifest.scripts.test.trim(),
          );
        // Pi applies setup only to temporary base worktrees. A worker may
        // have installed some of the PR's packages in the edit checkout.
        tests.push(
          "(cd " +
            dir +
            " && (test -f node_modules/.package-lock.json || npm ci) && " +
            scripts
              .map((name) =>
                name === "test"
                  ? "npm test" + (serialJest ? " -- --runInBand" : "")
                  : "npm run " + name,
              )
              .join(" && ") +
            ")",
        );
      } else if (
        rush &&
        typeof manifest.name === "string" &&
        /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/.test(
          manifest.name,
        ) &&
        !projects.has(manifest.name)
      ) {
        projects.set(manifest.name, dir);
        const runner =
          "../".repeat(dir.split("/").length) +
          "common/scripts/install-run-rushx.js";
        tests.push(
          "(cd " +
            dir +
            " && " +
            scripts.map((name) => "node " + runner + " " + name).join(" && ") +
            ")",
        );
      } else return null;
    }
    if (projects.size) {
      const names = [...projects.keys()];
      const runner = "node common/scripts/install-run-rush.js ";
      // A Homebrew libvips can trigger a native sharp build even in
      // a clean tree. Prefer the locked prebuilt dependency on macOS.
      const installEnv =
        process.platform === "darwin" ? "SHARP_IGNORE_GLOBAL_LIBVIPS=1 " : "";
      const install =
        installEnv + runner + "install --to " + names.join(" --to ");
      const installed = [...projects.values()]
        .map((dir) => "test -d " + dir + "/node_modules")
        .join(" && ");
      setup.unshift(install);
      tests.unshift(
        "(" + installed + " || " + install + ")",
        ...((typeof build === "function" ? build() : build)
          ? [runner + "build --to-except " + names.join(" --to-except ")]
          : []),
      );
    }
    const prefix = await nodePath(root);
    const parsed = cleanCheck({
      setup: prefix + setup.join(" && "),
      command: prefix + tests.join(" && "),
    });
    return "check" in parsed && parsed.check
      ? { ...parsed.check, from: "changed packages" }
      : null;
  } catch {
    // Missing manifests and unreadable or linked packages need an explicit check.
    return null;
  }
}
