import path from "node:path";
import os from "node:os";
import { config } from "dotenv";
process.umask(0o077);
const dir =
  process.env.WORKGRAPHD_CONFIG_DIR ||
  path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "workgraphd",
  );
process.env.PWUI_CONFIG_DIR = path.resolve(dir);
config({ path: path.join(dir, ".env"), quiet: true });
process.env.WORKGRAPHD_STATE_DIR = path.resolve(
  process.env.WORKGRAPHD_STATE_DIR ||
    path.join(
      process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
      "workgraphd",
    ),
);
const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "serve") {
    if (
      args.some((a) => !["--observer", "--active", "--legacy"].includes(a)) ||
      (args.includes("--observer") && args.includes("--active")) ||
      (args.includes("--legacy") && !args.includes("--active"))
    )
      throw Error("serve [--observer | --active [--legacy]]");
    process.env.WORKGRAPHD_MODE = args.includes("--active")
      ? "active"
      : "observer";
    await import("./index.ts");
  } else if (cmd === "review-pr") {
    await (await import("./reviewPr.ts")).reviewPr(args);
  } else if (cmd && cmd !== "--help") {
    await (await import("./admin.ts")).admin(cmd, args);
  } else
    console.log(
      "workgraphd serve [--observer | --active [--legacy]]\n  review-pr URL [--check | --rex]\n  config export | check FILE | apply FILE | stage DIRECTORY\n  project add PATH [NAME] | remove ID | group ID NAME | pause ID | unpause ID\n  attachment add ID FILE\n  inspect | backup DIRECTORY | reconcile UUID EVIDENCE\n  reconcile UUID --github [--preview]",
    );
} catch (e) {
  console.error(e instanceof Error ? e.message : "Command failed");
  process.exitCode = 1;
}
