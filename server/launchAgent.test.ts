import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../scripts/launch-agent.py", import.meta.url),
);
const daemon = fileURLToPath(new URL("../bin/workgraphd", import.meta.url));

it.runIf(process.platform === "darwin").each([
  ["--active", "4517"],
  ["--observer", "4520"],
])("renders a standard priority %s LaunchAgent for Rex", (mode, port) => {
  const job = render(mode, port);
  expect(job).toMatchObject({
    Label: "com.workgraph.workgraphd",
    ProgramArguments: [process.execPath, daemon, "serve", mode],
    ProcessType: "Standard",
    EnvironmentVariables: { WORKGRAPHD_PORT: port },
    KeepAlive: { SuccessfulExit: false },
    Umask: 0o077,
  });
  expect(job.EnvironmentVariables.DOTNET_ROOT).toBeUndefined();
});

function render(mode: string, port: string, ...extra: string[]) {
  const plist = execFileSync(
    "python3",
    [
      script,
      "--node",
      process.execPath,
      "--daemon",
      daemon,
      "--state",
      process.cwd(),
      "--config",
      process.cwd(),
      "--port",
      port,
      ...(mode === "--active" ? [mode] : []),
      ...extra,
    ],
    { stdio: "pipe" },
  );
  return JSON.parse(
    execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
      input: plist,
      encoding: "utf8",
    }),
  );
}

it.runIf(process.platform === "darwin")(
  "puts rustup proxies first so project toolchain pins apply to checks",
  () => {
    const root = mkdtempSync(join(tmpdir(), "rustup-"));
    const using = (bin: string) =>
      render("--active", "4517", "--rustup-bin", bin).EnvironmentVariables;
    try {
      expect(() => using("relative")).toThrow("one absolute directory");
      expect(() => using(root + ":/bin")).toThrow("one absolute directory");
      expect(() => using(root)).toThrow("Expected rustup, cargo and rustc");
      for (const tool of ["rustup", "cargo", "rustc"]) {
        const file = join(root, tool);
        writeFileSync(file, "#!/bin/sh\necho pinned\n");
        chmodSync(file, 0o700);
      }
      const env = using(root);
      expect(env.PATH).toBe(
        root + ":" + render("--active", "4517").EnvironmentVariables.PATH,
      );
      expect(
        execFileSync("/bin/sh", ["-c", "cargo --version"], {
          env,
          encoding: "utf8",
        }).trim(),
      ).toBe("pinned");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.runIf(process.platform === "darwin")(
  "places the chosen .NET SDK before a runtime on the service path",
  () => {
    const root = mkdtempSync(join(tmpdir(), "workgraph sdk "));
    const cli = join(root, "dotnet");
    const using = (path: string) =>
      render("--active", "4517", "--dotnet-root", path);
    try {
      expect(() => using("relative")).toThrow("absolute SDK directory");
      expect(() => using(root + ":/tmp")).toThrow("absolute SDK directory");
      expect(() => using(root)).toThrow("Cannot run dotnet");
      writeFileSync(cli, "#!/bin/sh\nexit 0\n");
      chmodSync(cli, 0o700);
      expect(() => using(root)).toThrow("No usable .NET SDK");
      writeFileSync(
        cli,
        '#!/bin/sh\n[ "$1" = "--list-sdks" ] || exit 1\necho "8.0.419 [$DOTNET_ROOT/sdk]"\n',
      );
      const env = using(root).EnvironmentVariables;
      expect(env.DOTNET_ROOT).toBe(root);
      expect(env.PATH).toBe(
        root + ":" + render("--active", "4517").EnvironmentVariables.PATH,
      );
      expect(
        execFileSync("/bin/sh", ["-c", "dotnet --list-sdks"], {
          env,
          encoding: "utf8",
        }).trim(),
      ).toBe("8.0.419 [" + root + "/sdk]");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
