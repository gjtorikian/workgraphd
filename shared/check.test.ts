import { describe, expect, it } from "vitest";
import {
  checkOrigin,
  checkStamp,
  cleanCheck,
  detectCheck,
  isMissingCheckReason,
  MAX_CHECK_CHARS,
  ownProof,
  type ProjectCheck,
  type RepoFacts,
} from "./check.ts";

function facts(
  files: string[],
  extra: Omit<RepoFacts, "files"> = {},
): RepoFacts {
  return { files: new Set(files), ...extra };
}

const scripts = (test: string) => ({ scripts: { test } });

describe("detectCheck", () => {
  it("runs a package's own test script with the manager the repo uses", () => {
    const cases: [RepoFacts, string, string][] = [
      [
        facts(["package.json", "bun.lock"], {
          packageJson: { ...scripts("bun test"), packageManager: "bun@1.4.4" },
        }),
        "bun run test",
        "bun install",
      ],
      [
        facts(["package.json", "pnpm-lock.yaml"], {
          packageJson: scripts("vitest run"),
        }),
        "pnpm run test",
        "pnpm install",
      ],
      [
        facts(["package.json", "yarn.lock"], { packageJson: scripts("jest") }),
        "yarn run test",
        "yarn install",
      ],
      [
        facts(["package.json", "package-lock.json"], {
          packageJson: scripts("vitest run"),
        }),
        "npm run test",
        "npm ci",
      ],
      [
        facts(["package.json"], { packageJson: scripts("node --test") }),
        "npm run test",
        "npm install",
      ],
    ];
    for (const [repo, command, setup] of cases) {
      expect(detectCheck(repo)).toEqual({
        command,
        setup,
        from: "package.json",
      });
    }
  });

  // What the repo declares beats what happens to be lying in it.
  it("believes packageManager over a stray lockfile", () => {
    const repo = facts(["package.json", "yarn.lock"], {
      packageJson: { ...scripts("vitest"), packageManager: "pnpm@9.1.0" },
    });
    expect(detectCheck(repo)?.command).toBe("pnpm run test");
  });

  // `npm init` writes a test script that only fails. A check that can never
  // pass would send every run back to revise.
  it("does not take the placeholder npm writes for a test script", () => {
    const repo = facts(["package.json"], {
      packageJson: scripts('echo "Error: no test specified" && exit 1'),
    });
    expect(detectCheck(repo)).toBeNull();
  });

  it("falls back to a Makefile's test target, still preparing the repo", () => {
    const makefile =
      ".PHONY: test\nbuild:\n\tgo build\ntest:\n\tgo test ./...\n";
    expect(detectCheck(facts(["Makefile", "go.mod"], { makefile }))).toEqual({
      command: "make test",
      setup: null,
      from: "Makefile",
    });
    expect(
      detectCheck(facts(["Makefile", "Gemfile"], { makefile }))?.setup,
    ).toBe("bundle install");
    // A variable named like the target is not the target.
    expect(
      detectCheck(facts(["Makefile"], { makefile: "test := 1\ntests:\n" })),
    ).toBeNull();
  });

  it("knows the ecosystems whose test command is a convention", () => {
    const cases: [string[], string, string | null][] = [
      [["Cargo.toml"], "cargo test", null],
      [["go.mod"], "go test ./...", null],
      [["mix.exs"], "mix test", "mix deps.get"],
      [["Package.swift"], "swift test", null],
      [["gradlew", "build.gradle.kts"], "./gradlew test", null],
      [["pom.xml"], "mvn test", null],
      [["mvnw", "pom.xml"], "./mvnw test", null],
      [["WorkOS.sln"], "dotnet test", null],
      [["Gemfile", "Rakefile"], "bundle exec rake", "bundle install"],
      [["Gemfile", "spec"], "bundle exec rspec", "bundle install"],
      [["pyproject.toml", "uv.lock"], "uv run pytest", "uv sync"],
      [
        ["pyproject.toml", "poetry.lock"],
        "poetry run pytest",
        "poetry install",
      ],
    ];
    for (const [files, command, setup] of cases) {
      expect(detectCheck(facts(files))).toMatchObject({ command, setup });
    }
    expect(
      detectCheck(
        facts(["composer.json"], { composerJson: scripts("phpunit") }),
      ),
    ).toEqual({
      command: "composer test",
      setup: "composer install",
      from: "composer.json",
    });
  });

  // No guess is better than a wrong one: the human is asked once instead.
  it("says nothing when the files do not say", () => {
    expect(detectCheck(facts([]))).toBeNull();
    expect(detectCheck(facts(["README.md", "docs"]))).toBeNull();
    expect(detectCheck(facts(["Gemfile"]))).toBeNull();
    expect(detectCheck(facts(["pyproject.toml", "tests"]))).toBeNull();
    expect(
      detectCheck(facts(["package.json"], { packageJson: { scripts: {} } })),
    ).toBeNull();
  });
});

describe("cleanCheck", () => {
  it("trims, and keeps a setup only when there is one", () => {
    expect(
      cleanCheck({ command: "  bun test ", setup: " bun install " }),
    ).toEqual({ check: { command: "bun test", setup: "bun install" } });
    expect(cleanCheck({ command: "make test", setup: "  " })).toEqual({
      check: { command: "make test", setup: null },
    });
    expect(cleanCheck({ command: "make test", setup: null })).toEqual({
      check: { command: "make test", setup: null },
    });
  });

  it("reads blank as nothing saved", () => {
    for (const input of [{}, { command: "" }, { command: "  " }, null, "x"]) {
      expect(cleanCheck(input)).toEqual({ check: null });
    }
  });

  it("refuses what is not one line of text", () => {
    const refused: unknown[] = [
      { command: 5 },
      { command: "a", setup: ["b"] },
      { setup: "bun install" },
      { command: "a\nb" },
      { command: "a", setup: "b\r\nc" },
      { command: "x".repeat(MAX_CHECK_CHARS + 1) },
    ];
    for (const input of refused) {
      expect(cleanCheck(input)).toHaveProperty("problem");
    }
  });
});

describe("what the UI says about a check", () => {
  it("names where it came from", () => {
    const base = { command: "bun test", setup: null };
    expect(checkOrigin({ ...base, source: "saved", from: "Settings" })).toBe(
      "set under Settings",
    );
    expect(
      checkOrigin({
        ...base,
        source: "settings",
        from: "~/r/.pi/workgraph.json",
      }),
    ).toBe("from ~/r/.pi/workgraph.json");
    expect(
      checkOrigin({ ...base, source: "detected", from: "package.json" }),
    ).toBe("found in package.json");
  });

  it("recognizes pi-workgraph's reason for a run with no check", () => {
    expect(
      isMissingCheckReason(
        "check: no check command; approve with a check or a checkWaiver",
      ),
    ).toBe(true);
    expect(isMissingCheckReason("check: exited 1")).toBe(false);
    expect(isMissingCheckReason(null)).toBe(false);
  });
});

describe("the check on a card", () => {
  const detected: ProjectCheck = {
    command: "bun run test",
    setup: "bun install",
    source: "detected",
    from: "package.json",
  };
  const fromSettings: ProjectCheck = { ...detected, source: "settings" };
  const ours = { workgraph_check: "bun run test", pwui_check_auto: true };

  it("is the card's own when a person put it there, or waived it", () => {
    expect(ownProof({})).toBe(false);
    expect(ownProof({ workgraph_check: "  " })).toBe(false);
    expect(ownProof({ workgraph_check: "make test" })).toBe(true);
    // pi-workgraph reads a hand-written `true` as the shell builtin.
    expect(ownProof({ workgraph_check: true })).toBe(true);
    expect(ownProof({ workgraph_check_waiver: "prose only" })).toBe(true);
    // What this board wrote is the repo's check, not the card's.
    expect(ownProof(ours)).toBe(false);
    expect(ownProof({ ...ours, pwui_check_auto: "true" })).toBe(false);
    // A waiver stands whatever else is on the card.
    expect(ownProof({ ...ours, workgraph_check_waiver: "docs" })).toBe(true);
  });

  it("is written when the board supplies it, and marked as the board's", () => {
    expect(checkStamp({}, detected)).toEqual(ours);
    expect(checkStamp({}, { ...detected, source: "saved" })).toEqual(ours);
    expect(checkStamp(ours, { ...detected, command: "bun run ci" })).toEqual({
      workgraph_check: "bun run ci",
      pwui_check_auto: true,
    });
  });

  it("is left alone when it is the card's own", () => {
    expect(checkStamp({ workgraph_check: "make test" }, detected)).toEqual({});
    expect(checkStamp({ workgraph_check_waiver: "docs" }, detected)).toEqual(
      {},
    );
    expect(checkStamp({ workgraph_check: "make test" }, null)).toEqual({});
  });

  it("is not written, and is taken back off, when the board supplies none", () => {
    expect(checkStamp({}, fromSettings)).toEqual({});
    expect(checkStamp({}, null)).toEqual({});
    const cleared = { workgraph_check: "", pwui_check_auto: false };
    expect(checkStamp(ours, fromSettings)).toEqual(cleared);
    expect(checkStamp(ours, null)).toEqual(cleared);
    // Cleared once, there is nothing left to clear.
    expect(checkStamp(cleared, null)).toEqual({});
  });
});
