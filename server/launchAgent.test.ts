import { execFileSync } from "node:child_process";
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
  const plist = execFileSync("python3", [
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
  ]);
  const job = JSON.parse(
    execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
      input: plist,
      encoding: "utf8",
    }),
  );
  expect(job).toMatchObject({
    Label: "com.workgraph.workgraphd",
    ProgramArguments: [process.execPath, daemon, "serve", mode],
    ProcessType: "Standard",
    EnvironmentVariables: { WORKGRAPHD_PORT: port },
    KeepAlive: { SuccessfulExit: false },
    Umask: 0o077,
  });
});
