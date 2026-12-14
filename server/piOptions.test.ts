import { afterEach, describe, expect, it, vi } from "vitest";
import { getPiOptions, parsePiOptions } from "./piOptions.ts";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("node:child_process", () => ({
  execFile: Object.assign(vi.fn(), {
    [Symbol.for("nodejs.util.promisify.custom")]: run,
  }),
}));

const models = `provider      model                                   context  max-out  thinking  images
anthropic     claude-opus-4-6                         1M       128K     yes       yes
fireworks     accounts/fireworks/models/glm-5p2        202.8K   131.1K   yes       no
fireworks     glm-latest                              1M       131.1K   yes       no
custom        fast-model                              32K      4K       no        no
`;
const help =
  "  --thinking <level>             Set thinking level: off, minimal, low, medium, high, xhigh, max\n";

afterEach(() => {
  run.mockReset();
  vi.unstubAllEnvs();
});

describe("Pi CLI options", () => {
  it("preserves provider IDs, nested model paths, and custom aliases from the installed CLI", () => {
    expect(parsePiOptions(`\u001b[32m${models}\u001b[0m`, help)).toEqual({
      models: [
        { provider: "anthropic", id: "claude-opus-4-6" },
        { provider: "fireworks", id: "accounts/fireworks/models/glm-5p2" },
        { provider: "fireworks", id: "glm-latest" },
        { provider: "custom", id: "fast-model" },
      ],
      thinkingLevels: [
        "off",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ],
    });
  });

  it("uses the installed version's thinking list instead of assuming max exists", () => {
    expect(
      parsePiOptions(models, help.replace(", xhigh, max", "")).thinkingLevels,
    ).toEqual(["off", "minimal", "low", "medium", "high"]);
  });

  it("accepts an empty authenticated inventory and rejects changed CLI output", () => {
    expect(
      parsePiOptions(
        "No models available.\nUse /login to authenticate.\n",
        help,
      ).models,
    ).toEqual([]);
    expect(() => parsePiOptions("provider id\nchanged format", help)).toThrow();
    expect(() => parsePiOptions(`${models}broken row`, help)).toThrow();
    expect(() => parsePiOptions(models, "--thinking <level>")).toThrow();
  });

  it("shares concurrent reads and refreshes from the configured Pi home next time", async () => {
    vi.stubEnv("PWUI_PI_HOME", "/test/pi-home");
    run.mockImplementation(async (_command: string, args: string[]) => ({
      stdout: args[0] === "--help" ? help : models,
      stderr: "",
    }));
    const first = getPiOptions();
    const second = getPiOptions();
    expect(second).toBe(first);
    expect(await first).toEqual(parsePiOptions(models, help));
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith(
      "pi",
      ["--list-models"],
      expect.objectContaining({
        env: expect.objectContaining({ PI_CODING_AGENT_DIR: "/test/pi-home" }),
        timeout: 30_000,
        killSignal: "SIGKILL",
      }),
    );
    await getPiOptions();
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("reports an actionable error without forwarding provider diagnostics and retries", async () => {
    run.mockRejectedValueOnce(new Error("private provider configuration"));
    run.mockResolvedValueOnce({ stdout: help, stderr: "" });
    await expect(getPiOptions()).rejects.toMatchObject({
      status: 503,
      message:
        "Could not load Pi options. Check that pi --list-models and pi --help work, then Refresh.",
    });
    run.mockResolvedValueOnce({ stdout: models, stderr: "" });
    run.mockResolvedValueOnce({ stdout: help, stderr: "" });
    expect((await getPiOptions()).models).toHaveLength(4);
  });
});
