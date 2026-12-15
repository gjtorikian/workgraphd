// Pi 1.6's CLI can list MCP tools but cannot call one. Use the installed
// CLI's own MCP connection and OAuth store in a short-lived process. No
// model, repository config, extensions, interactive login or bot token.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function piModules() {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const bin = path.join(dir, "pi");
    try {
      fs.accessSync(bin, fs.constants.X_OK);
    } catch {
      continue;
    }
    // npm symlinks pi to dist/[bundle/]cli.js. Homebrew supplies a shell wrapper
    // alongside libexec/bin/pi. Never interpret the wrapper as source.
    const executable = fs.realpathSync(bin);
    const brew = path.resolve(path.dirname(executable), "../libexec/bin/pi");
    const cli = fs.existsSync(brew) ? fs.realpathSync(brew) : executable;
    const parent = path.dirname(cli);
    const root = path.resolve(
      parent,
      path.basename(parent) === "bundle" ? "../.." : "..",
    );
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, "package.json"), "utf8"),
    );
    if (pkg.name !== "@earendil-works/pi-coding-agent") break;
    return path.join(root, "dist/extensions/mcp");
  }
  throw Error("Pi MCP runtime unavailable");
}

async function read() {
  const dir = piModules();
  const { loadMcpConfig, getMcpToolExposure } = await import(
    pathToFileURL(path.join(dir, "config.js")).href
  );
  const cwd = process.cwd();
  const { servers } = loadMcpConfig({
    agentDir: process.env.PI_CODING_AGENT_DIR,
    projectTrusted: false,
    cwd,
  });
  const entry = servers.find((s) => s.scope === "global" && s.name === "slack");
  const tool = "slack_read_thread";
  if (
    !entry ||
    entry.config.enabled === false ||
    !/^https:\/\/mcp\.slack\.com\/mcp\/?$/.test(entry.config.url) ||
    getMcpToolExposure(entry.config, tool) === "hidden"
  )
    return { error: "config" };

  const {
    McpServerConnection,
    McpOAuthCredentialStore,
    createDefaultTransport,
  } = await import(pathToFileURL(path.join(dir, "runtime.js")).href);
  const connection = new McpServerConnection({
    entry,
    cwd,
    createTransport: createDefaultTransport,
    credentials: new McpOAuthCredentialStore(),
    onTools() {},
  });
  try {
    await connection.getClient();
    if (!connection.tools.some((t) => t.name === tool))
      return { error: "config" };
    const args = JSON.parse(fs.readFileSync(0, "utf8"));
    const result = await connection.callTool(tool, args, { timeoutMs: 10000 });
    if (result.isError) return { error: "access" };
    let page = result.structuredContent;
    if (typeof page?.messages !== "string") {
      const texts = result.content.filter((part) => part.type === "text");
      if (texts.length !== 1) return { error: "format" };
      try {
        page = JSON.parse(texts[0].text);
      } catch {
        return { error: "format" };
      }
    }
    if (typeof page?.messages !== "string") return { error: "format" };
    return {
      messages: page.messages,
      pagination: page.pagination_info ?? page.response_metadata,
    };
  } catch {
    return { error: connection.state === "needs-auth" ? "login" : "access" };
  } finally {
    await connection.close();
  }
}

// stdout is a private pipe. Do not forward server errors, OAuth details,
// server instructions or diagnostics.
const result = await read().catch(() => ({ error: "runtime" }));
process.stdout.write(JSON.stringify(result));
