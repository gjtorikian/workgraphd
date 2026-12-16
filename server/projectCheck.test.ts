import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Issue } from "../shared/types.ts";
import { HttpError } from "./httpError.ts";
import { normalizeIssue } from "./normalize.ts";
import {
  CHECK_ENV_VAR,
  checkForReady,
  repoFacts,
  resolveCheck,
} from "./projectCheck.ts";
import type { RegistryEntry } from "./registry.ts";
import { showIssue } from "./store.ts";
import { scratch, seed, type Scratch } from "./testStore.ts";

let box: Scratch;

beforeEach(() => {
  box = scratch();
});

afterEach(() => {
  box.cleanup();
});

function write(dir: string, name: string, value: unknown): void {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

/** A repo that tests with bun, as its files say. */
function bunRepo(name = "emulate"): RegistryEntry {
  const dir = box.repo(name);
  write(dir, "package.json", {
    scripts: { test: "bun test" },
    packageManager: "bun@1.4.4",
  });
  write(dir, "bun.lock", "");
  return { id: name, name, path: dir };
}

function plainRepo(name = "notes"): RegistryEntry {
  const dir = box.repo(name);
  write(dir, "README.md", "# notes\n");
  return { id: name, name, path: dir };
}

const sent = (env: Record<string, string>) =>
  JSON.parse(env[CHECK_ENV_VAR] ?? "null") as unknown;

describe("repoFacts", () => {
  it("reads the top of the repo and the manifests that say how it is tested", async () => {
    const entry = bunRepo();
    write(entry.path, "Makefile", "test:\n\tbun test\n");
    const facts = await repoFacts(entry.path);
    expect([...facts.files].sort()).toEqual([
      "Makefile",
      "bun.lock",
      "package.json",
    ]);
    expect(facts.packageJson).toMatchObject({ packageManager: "bun@1.4.4" });
    expect(facts.makefile).toContain("test:");
  });

  it("holds nothing for a repo that is gone or a manifest that does not parse", async () => {
    expect((await repoFacts(path.join(box.root, "gone"))).files.size).toBe(0);
    const dir = box.repo("broken");
    write(dir, "package.json", "{ not json");
    expect((await repoFacts(dir)).packageJson).toBeUndefined();
  });
});

describe("resolveCheck", () => {
  it("only tries changed packages when saved, Pi and root checks are absent", async () => {
    let calls = 0;
    const packages = async () => {
      calls++;
      return { command: "npm test", setup: "npm ci", from: "changed packages" };
    };
    const entry = plainRepo();
    await resolveCheck(bunRepo(), null, packages);
    await resolveCheck(entry, { command: "make test", setup: null }, packages);
    expect(calls).toBe(0);
    const { env } = await resolveCheck(entry, null, packages);
    expect(sent(env)).toEqual({ command: "npm test", setup: "npm ci" });
    write(entry.path, ".pi/workgraph.json", {
      check: { command: "custom test" },
    });
    await resolveCheck(entry, null, packages);
    expect(calls).toBe(1);
  });

  it("works the check out from the repo and tells the run", async () => {
    const entry = bunRepo();
    const { view, env } = await resolveCheck(entry, null);
    expect(view).toEqual({
      projectId: "emulate",
      name: "emulate",
      check: {
        command: "bun run test",
        setup: "bun install",
        source: "detected",
        from: "package.json",
      },
      saved: null,
      detected: {
        command: "bun run test",
        setup: "bun install",
        from: "package.json",
      },
    });
    expect(sent(env)).toEqual({
      command: "bun run test",
      setup: "bun install",
    });
  });

  it("lets a check typed under Settings win over what was found", async () => {
    const { view, env } = await resolveCheck(bunRepo(), {
      command: "bun run ci",
      setup: null,
    });
    expect(view.check).toEqual({
      command: "bun run ci",
      setup: null,
      source: "saved",
      from: "Settings",
    });
    // No setup typed, none sent: the detected one belonged to another command.
    expect(sent(env)).toEqual({ command: "bun run ci" });
  });

  // pi-workgraph reads the repo's own settings without help. Sending the
  // same thing again would make this board a second source for it.
  it("sends nothing when the repo's own Pi settings hold the check", async () => {
    const entry = bunRepo();
    write(entry.path, ".pi/workgraph.json", {
      check: {
        command: "bun run test:all",
        setup: "bun install --frozen-lockfile",
      },
    });
    const { view, env } = await resolveCheck(entry, null);
    expect(view.check).toMatchObject({
      command: "bun run test:all",
      setup: "bun install --frozen-lockfile",
      source: "settings",
    });
    expect(view.check?.from).toMatch(/\.pi\/workgraph\.json$/);
    expect(env).toEqual({});
  });

  it("reads the machine's settings when the repo has none", async () => {
    write(box.piHome, "settings.json", {
      workgraph: { check: { command: "make test" } },
    });
    const { view, env } = await resolveCheck(plainRepo(), null);
    expect(view.check).toMatchObject({
      command: "make test",
      source: "settings",
    });
    expect(env).toEqual({});
  });

  // WORKGRAPH_CHECK replaces the settings block whole, so what the repo set
  // beside the command has to ride along or it would be lost.
  it("carries the rest of a settings block that names no command", async () => {
    const entry = bunRepo();
    write(entry.path, ".pi/settings.json", {
      workgraph: {
        check: {
          setup: "bun install --frozen-lockfile",
          timeoutMs: 120_000,
          testGlobs: ["test/**"],
        },
      },
    });
    const { view, env } = await resolveCheck(entry, null);
    expect(view.check).toMatchObject({
      command: "bun run test",
      setup: "bun install --frozen-lockfile",
      source: "detected",
    });
    expect(sent(env)).toEqual({
      command: "bun run test",
      setup: "bun install --frozen-lockfile",
      timeoutMs: 120_000,
      testGlobs: ["test/**"],
    });
  });

  // A bad value in WORKGRAPH_CHECK stops dispatch, so only what pi-workgraph
  // would accept is carried.
  it("does not carry values pi-workgraph would refuse", async () => {
    const entry = bunRepo();
    write(entry.path, ".pi/workgraph.json", {
      check: { timeoutMs: "60s", testGlobs: [], setup: 7 },
    });
    expect(sent((await resolveCheck(entry, null)).env)).toEqual({
      command: "bun run test",
      setup: "bun install",
    });
  });

  it("knows nothing for a repo whose files do not say", async () => {
    const { view, env } = await resolveCheck(plainRepo(), null);
    expect(view.check).toBeNull();
    expect(view.detected).toBeNull();
    expect(env).toEqual({});
  });
});

describe("checkForReady", () => {
  function issueIn(entry: RegistryEntry, metadata = {}): Issue {
    const id = seed(entry.path, { metadata });
    return normalizeIssue(showIssue(entry.path, id)!);
  }

  const refused = (run: Promise<unknown>) =>
    run.then(
      () => null,
      (e: unknown) => e,
    );

  // The command goes on the card, so the card carries its proof to
  // whichever coordinator picks it up, one started before the check was
  // saved included.
  it("lets work through wherever a check is known, and says what to write on the card", async () => {
    const entry = bunRepo();
    expect(
      await checkForReady(entry, null, issueIn(entry), undefined, "approve"),
    ).toEqual({ workgraph_check: "bun run test", pwui_check_auto: true });
    const bare = plainRepo();
    expect(
      await checkForReady(
        bare,
        { command: "make test", setup: null },
        issueIn(bare),
        undefined,
        "follow-up",
      ),
    ).toEqual({ workgraph_check: "make test", pwui_check_auto: true });
    // Low-risk work is not refused for lacking one, but runs it when known.
    expect(
      await checkForReady(entry, null, issueIn(entry), "low", "approve"),
    ).toEqual({ workgraph_check: "bun run test", pwui_check_auto: true });
  });

  // pi-workgraph applies the repo's own settings itself. A copy on the card
  // would outrank a later edit of that file.
  it("writes nothing on the card when the repo's own settings hold the check", async () => {
    const entry = bunRepo();
    write(entry.path, ".pi/workgraph.json", {
      check: { command: "bun run ci" },
    });
    expect(
      await checkForReady(entry, null, issueIn(entry), undefined, "approve"),
    ).toEqual({});
    // And takes off what this board wrote before the file existed.
    expect(
      await checkForReady(
        entry,
        null,
        issueIn(entry, {
          workgraph_check: "bun run test",
          pwui_check_auto: true,
        }),
        undefined,
        "approve",
      ),
    ).toEqual({ workgraph_check: "", pwui_check_auto: false });
  });

  it("replaces a check this board wrote, and leaves one a person set", async () => {
    const entry = bunRepo();
    const now = { command: "bun run ci", setup: null };
    expect(
      await checkForReady(
        entry,
        now,
        issueIn(entry, {
          workgraph_check: "bun run test",
          pwui_check_auto: true,
        }),
        undefined,
        "approve",
      ),
    ).toEqual({ workgraph_check: "bun run ci", pwui_check_auto: true });
    expect(
      await checkForReady(
        entry,
        now,
        issueIn(entry, { workgraph_check: "bun run smoke" }),
        undefined,
        "approve",
      ),
    ).toEqual({});
  });

  it("refuses work above low risk in a repo with no check, and says where to add one", async () => {
    const entry = plainRepo();
    const approve = await refused(
      checkForReady(entry, null, issueIn(entry), undefined, "approve"),
    );
    expect(approve).toBeInstanceOf(HttpError);
    expect((approve as HttpError).status).toBe(409);
    expect((approve as HttpError).message).toBe(
      "notes has no check command, and work above low risk cannot pass without one. " +
        "Add one under Settings → Checks, then run this again.",
    );
    const followUp = await refused(
      checkForReady(entry, null, issueIn(entry), "high", "follow-up"),
    );
    expect((followUp as HttpError).message).toMatch(/then send this again\.$/);
    // Work that starts the moment it is added has no approval to change.
    const create = await refused(
      checkForReady(entry, null, null, undefined, "create"),
    );
    expect((create as HttpError).message).toMatch(
      /Add one under Settings → Checks, then create this again\.$/,
    );
    const imported = await refused(
      checkForReady(entry, null, null, undefined, "import"),
    );
    expect((imported as HttpError).message).toMatch(
      /then import this again\.$/,
    );
    // An issue that is not there yet is judged as medium, like any other.
    expect(
      await refused(checkForReady(entry, null, null, undefined, "approve")),
    ).toBeInstanceOf(HttpError);
  });

  it("asks nothing of low-risk work, or of an issue with its own check or waiver", async () => {
    const entry = plainRepo();
    // One Shot stamps low.
    expect(
      await checkForReady(entry, null, issueIn(entry), "low", "approve"),
    ).toEqual({});
    // A follow-up keeps the tier the issue already has.
    expect(
      await checkForReady(
        entry,
        null,
        issueIn(entry, { workgraph_risk_tier: "low" }),
        undefined,
        "follow-up",
      ),
    ).toEqual({});
    for (const own of [
      { workgraph_check: "make test" },
      { workgraph_check_waiver: "prose only" },
    ]) {
      expect(
        await checkForReady(
          entry,
          null,
          issueIn(entry, own),
          undefined,
          "approve",
        ),
      ).toEqual({});
    }
  });

  // A check this board wrote is not the card's own. With the repo's check
  // gone there is nothing to run, and the card must not slip through on a
  // command that is about to be taken off it.
  it("still refuses a card whose only check is one this board wrote and no longer knows", async () => {
    const entry = plainRepo();
    const stale = issueIn(entry, {
      workgraph_check: "make links",
      pwui_check_auto: true,
    });
    expect(
      await refused(checkForReady(entry, null, stale, undefined, "approve")),
    ).toBeInstanceOf(HttpError);
  });

  // With the gate turned down in Pi's settings pi-workgraph never stops for
  // a missing check, so refusing here would be this board's rule alone.
  it("asks nothing where the policy does not enforce the check gate", async () => {
    const entry = plainRepo();
    write(box.piHome, "workgraph.json", {
      policy: { medium: { gates: { check: "observe" } } },
    });
    expect(
      await checkForReady(entry, null, issueIn(entry), undefined, "approve"),
    ).toEqual({});
    // High is still enforced.
    expect(
      await refused(
        checkForReady(entry, null, issueIn(entry), "high", "approve"),
      ),
    ).toBeInstanceOf(HttpError);
  });
});
