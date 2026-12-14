import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { SpawnOptions } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTriage,
  SKIP_PLAN_AT,
  skipsPlan,
  TRIAGE_EXTENSION_PATH,
  triageMarks,
  triageState,
  type TriageSpawner,
} from "./triage.ts";
import {
  GATEWAY_CLEF,
  pickClef,
  QUESTIONS,
  runTriage,
  TRIAGE_JOB_ENV,
  TRIAGE_RESULT_ENV,
  type ClassifierRegistry,
  type Fetcher,
  type ProviderLogin,
  type TriageJob,
  type TriageResult,
} from "./triage-extension.ts";

const WORK = {
  key: "new",
  repo: "emulate",
  title: "Check PR 7 for correctness",
  description: "check PR 7 for correctness",
};

class FakeChild extends EventEmitter {
  kills: string[] = [];
  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal ?? "SIGTERM");
    return true;
  }
}

interface Call {
  cmd: string;
  args: string[];
  opts: SpawnOptions;
  job: TriageJob;
  child: FakeChild;
}

/** A stand-in for pi: reads the job as the real session would, writes what
 * `answer` returns, and exits. */
function fakePi(
  answer: (job: TriageJob) => TriageResult | "silent" | "hang" | Error,
): { calls: Call[]; spawner: TriageSpawner } {
  const calls: Call[] = [];
  const spawner: TriageSpawner = (cmd, args, opts) => {
    const env = opts.env as NodeJS.ProcessEnv;
    const job = JSON.parse(
      fs.readFileSync(env[TRIAGE_JOB_ENV]!, "utf8"),
    ) as TriageJob;
    const child = new FakeChild();
    calls.push({ cmd, args, opts, job, child });
    const result = answer(job);
    if (result instanceof Error) {
      queueMicrotask(() => child.emit("error", result));
    } else if (result !== "hang") {
      if (result !== "silent") {
        fs.writeFileSync(env[TRIAGE_RESULT_ENV]!, JSON.stringify(result));
      }
      queueMicrotask(() => child.emit("exit", 0));
    }
    return child;
  };
  return { calls, spawner };
}

const prior = process.env.PWUI_TRIAGE;
afterEach(() => {
  if (prior === undefined) delete process.env.PWUI_TRIAGE;
  else process.env.PWUI_TRIAGE = prior;
});

describe("what triage decides", () => {
  it("skips the plan only past even odds, and plans without a verdict", () => {
    expect(skipsPlan(undefined)).toBe(false);
    expect(skipsPlan(0.5)).toBe(false);
    expect(skipsPlan(SKIP_PLAN_AT)).toBe(true);
    expect(skipsPlan(0.95)).toBe(true);
  });

  it("leaves its verdict on the card, and nothing when it has none", () => {
    expect(triageMarks(0.834)).toEqual({
      pwui_triage: "low",
      pwui_triage_low: 0.83,
    });
    expect(triageMarks(0.2)).toEqual({
      pwui_triage: "high",
      pwui_triage_low: 0.2,
    });
    expect(triageMarks(undefined)).toEqual({});
  });

  it("shows the classifier the repo and the request, once", () => {
    // A one-line request is its own title.
    expect(triageState(WORK)).toEqual({
      repository: "emulate",
      request: "Check PR 7 for correctness",
    });
    expect(
      triageState({ ...WORK, description: "It broke pagination.\nSee #9." }),
    ).toEqual({
      repository: "emulate",
      request: "Check PR 7 for correctness",
      details: "It broke pagination.\nSee #9.",
    });
  });
});

describe("asking pi", () => {
  it("runs one session with only the triage extension, and reads its answer", async () => {
    const { calls, spawner } = fakePi(() => ({
      model: "cloudflare-workers-ai/@cf/cloudflare/clef",
      low: { new: 0.91, other: 0.2 },
    }));
    const chances = await createTriage({ spawner }).chances([
      WORK,
      { ...WORK, key: "other", title: "Redo the cache layer" },
    ]);
    expect([...chances]).toEqual([
      ["new", 0.91],
      ["other", 0.2],
    ]);

    expect(calls).toHaveLength(1);
    const { cmd, args, opts, job } = calls[0]!;
    expect(cmd).toBe("pi");
    expect(args).toEqual([
      "-p",
      "--no-session",
      "-ne",
      "-ns",
      "-np",
      "-nc",
      "--no-themes",
      "-e",
      TRIAGE_EXTENSION_PATH,
      "triage",
    ]);
    // pi waits on a stdin it can read; it gets none.
    expect(opts.stdio).toEqual(["ignore", "ignore", "ignore"]);
    expect(job.items.map((item) => item.key)).toEqual(["new", "other"]);
    expect(job.items[1]!.state).toMatchObject({
      request: "Redo the cache layer",
    });
    // The job and its answer do not outlive the call.
    expect(
      fs.existsSync((opts.env as NodeJS.ProcessEnv)[TRIAGE_JOB_ENV]!),
    ).toBe(false);
  });

  it("asks nothing for no work, or when switched off", async () => {
    const { calls, spawner } = fakePi(() => ({ low: { new: 0.9 } }));
    const triage = createTriage({ spawner });
    expect((await triage.chances([])).size).toBe(0);
    process.env.PWUI_TRIAGE = "0";
    expect((await triage.chances([WORK])).size).toBe(0);
    expect(calls).toEqual([]);
  });

  // Triage only removes a step, so no answer means the work is planned.
  it("has no verdict, and says why once, whatever goes wrong", async () => {
    const cases: [string, Parameters<typeof fakePi>[0]][] = [
      [
        "Pi has no Clef model it can use",
        () => ({ error: "Pi has no Clef model it can use" }),
      ],
      ["pi wrote no answer", () => "silent"],
      ["the classifier did not answer", () => ({ low: {} })],
      ["the classifier did not answer", () => ({ low: { new: 7 } })],
      [
        "pi is not on the server's PATH",
        () => Object.assign(new Error("spawn pi"), { code: "ENOENT" }),
      ],
      ["pi could not be started", () => new Error("EACCES with a secret")],
    ];
    for (const [why, answer] of cases) {
      const logs: string[] = [];
      const { spawner } = fakePi(answer);
      const triage = createTriage({ spawner, log: (line) => logs.push(line) });
      expect((await triage.chances([WORK])).size).toBe(0);
      expect((await triage.chances([WORK])).size).toBe(0);
      expect(logs).toEqual([
        `[pi-workgraph-ui] triage has no answer (${why}); work is planned`,
      ]);
    }
  });

  it("stops a session that takes too long", async () => {
    const logs: string[] = [];
    const { calls, spawner } = fakePi(() => "hang");
    const triage = createTriage({
      spawner,
      timeoutMs: 20,
      log: (line) => logs.push(line),
    });
    expect((await triage.chances([WORK])).size).toBe(0);
    expect(calls[0]!.child.kills).toEqual(["SIGKILL"]);
    expect(logs[0]).toContain("pi took too long");
  });
});

describe("the session's side: asking the classifier", () => {
  const clef = { provider: "cloudflare-workers-ai", id: "@cf/cloudflare/clef" };
  const flash = { provider: "openrouter", id: "cloudflare/clef-flash" };
  const jev = { provider: "typesafe", id: "jev-latest" };
  const job: TriageJob = {
    items: [
      { key: "a", state: { request: "check PR 7" } },
      { key: "b", state: { request: "redo the cache layer" } },
    ],
  };

  const onOpenRouter = { provider: "openrouter", id: "cloudflare/clef" };
  /** What Pi resolves for a login to Cloudflare's AI Gateway. */
  const gatewayLogin: ProviderLogin = {
    auth: {
      headers: {
        "cf-aig-authorization": "Bearer gateway-key",
        Authorization: null,
      },
    },
    env: { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_GATEWAY_ID: "gw" },
  };
  const GATEWAY_URL =
    "https://gateway.ai.cloudflare.com/v1/acct/gw/compat/responses";
  const REFUSED = {
    result: null,
    success: false,
    errors: [{ code: 10000, message: "Authentication error" }],
  };
  const says = (low: number) => ({
    stopReason: "stop",
    answers: {
      priority: { type: "choice", probabilities: { low, high: 1 - low } },
    },
  });

  interface GatewayRequest {
    url: string;
    headers: Record<string, string>;
    body: { model: string; state: Record<string, unknown>; questions: unknown };
  }

  /** A stand-in for the gateway: keeps each request, and replies as told. */
  function gateway(
    reply: (
      body: GatewayRequest["body"],
    ) => { status?: number; body: unknown } | Error,
  ): { requests: GatewayRequest[]; fetcher: Fetcher } {
    const requests: GatewayRequest[] = [];
    const fetcher: Fetcher = async (url, init) => {
      const body = JSON.parse(init.body) as GatewayRequest["body"];
      requests.push({ url, headers: init.headers, body });
      const out = reply(body);
      if (out instanceof Error) throw out;
      const status = out.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () =>
          typeof out.body === "string" ? out.body : JSON.stringify(out.body),
      };
    };
    return { requests, fetcher };
  }

  /** `available` is what Pi has a login for. With no `login`, Pi has no
   * gateway login, and nothing here reaches the network. */
  function registry(
    available: (typeof clef)[],
    classify: ClassifierRegistry["classify"],
    login?: ProviderLogin | Error,
  ): ClassifierRegistry {
    return {
      getAvailableOfType: () => available,
      getProviderAuth: async () => {
        if (login instanceof Error) throw login;
        return login;
      },
      classify,
    };
  }

  it("uses Clef, then its smaller sibling, and nothing else", () => {
    expect(pickClef([jev, flash, clef])).toBe(clef);
    expect(pickClef([jev, flash])).toBe(flash);
    expect(pickClef([jev])).toBeNull();
    expect(
      pickClef([{ provider: "openrouter", id: "cloudflare/clef-omni" }]),
    ).toBeNull();
  });

  it("asks one question per item and reports the chance of low", async () => {
    const asked: unknown[] = [];
    const result = await runTriage(
      registry([clef], async (model, context) => {
        asked.push([model.id, context.state, context.questions]);
        const low = context.state.request === "check PR 7" ? 0.9 : 0.1;
        return {
          stopReason: "stop",
          answers: {
            priority: {
              type: "choice",
              probabilities: { low, high: 1 - low },
            },
          },
        };
      }),
      job,
    );
    expect(result).toEqual({
      model: "cloudflare-workers-ai/@cf/cloudflare/clef",
      low: { a: 0.9, b: 0.1 },
    });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toEqual([
      "@cf/cloudflare/clef",
      { request: "check PR 7" },
      QUESTIONS,
    ]);
  });

  it("says what to do when Pi has no Clef model", async () => {
    const result = await runTriage(
      registry([jev], async () => ({})),
      job,
    );
    expect(result.error).toMatch(/Pi has no Clef model it can use/);
    expect(result.low).toBeUndefined();
  });

  it("keeps the answers it got, and reports a failure only when it got none", async () => {
    const partial = await runTriage(
      registry([clef], async (_model, context) => {
        if (context.state.request === "check PR 7")
          throw new Error("rate limited");
        return {
          stopReason: "stop",
          answers: { priority: { probabilities: { low: 0.2 } } },
        };
      }),
      job,
    );
    expect(partial).toEqual({
      model: "cloudflare-workers-ai/@cf/cloudflare/clef",
      low: { b: 0.2 },
    });

    const none = await runTriage(
      registry([clef], async () => ({
        stopReason: "error",
        errorMessage: "401 from the provider",
      })),
      job,
    );
    expect(none.low).toEqual({});
    expect(none.error).toBe(
      "Pi's cloudflare-workers-ai login: 401 from the provider",
    );
  });

  // Pi's gateway provider serves no classifier, but the gateway runs Clef,
  // so one Cloudflare login is enough.
  it("asks Clef through the gateway, with the gateway login alone", async () => {
    const { requests, fetcher } = gateway((body) => ({
      body: {
        model: "@cf/cloudflare/clef",
        answers: says(body.state.request === "check PR 7" ? 0.94 : 0.02)
          .answers,
        usage: { input_tokens: 249, output_tokens: 0 },
      },
    }));
    const throughPi: unknown[] = [];
    const result = await runTriage(
      registry(
        [],
        async (model) => {
          throughPi.push(model);
          return says(0.5);
        },
        gatewayLogin,
      ),
      job,
      fetcher,
    );
    expect(result).toEqual({
      model: "cloudflare-ai-gateway/workers-ai/@cf/cloudflare/clef",
      low: { a: 0.94, b: 0.02 },
    });
    expect(throughPi).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({
      url: GATEWAY_URL,
      // The header goes as Pi resolved it, and no other key with it.
      headers: {
        "Content-Type": "application/json",
        "cf-aig-authorization": "Bearer gateway-key",
      },
      body: {
        model: GATEWAY_CLEF,
        state: { request: "check PR 7" },
        questions: QUESTIONS,
      },
    });
  });

  it("turns to Clef's own login when the gateway refuses, and stays there", async () => {
    const many: TriageJob = {
      items: Array.from({ length: 12 }, (_, n) => ({
        key: `k${n}`,
        state: { request: `request ${n}` },
      })),
    };
    const { requests, fetcher } = gateway(() => ({
      status: 401,
      body: REFUSED,
    }));
    const result = await runTriage(
      registry([onOpenRouter], async () => says(0.3), gatewayLogin),
      many,
      fetcher,
    );
    expect(result.model).toBe("openrouter/cloudflare/clef");
    expect(Object.keys(result.low ?? {})).toHaveLength(12);
    expect(result.error).toBeUndefined();
    // Later items do not pay for the way that was refused.
    expect(requests.length).toBeLessThan(12);
  });

  it("names each login that failed, and never the key", async () => {
    const { fetcher } = gateway(() => ({ status: 401, body: REFUSED }));
    const result = await runTriage(
      registry(
        [clef],
        async () => ({ stopReason: "error", errorMessage: "401 refused" }),
        gatewayLogin,
      ),
      job,
      fetcher,
    );
    expect(result.low).toEqual({});
    expect(result.error).toBe(
      "Pi's Cloudflare AI Gateway login: 401 Authentication error; Pi's cloudflare-workers-ai login: 401 refused",
    );
    expect(JSON.stringify(result)).not.toContain("gateway-key");
  });

  it("says why the gateway gave no answer", async () => {
    const cases: [string, Parameters<typeof gateway>[0]][] = [
      [
        "400 Compatibility endpoint: responses is not supported.",
        () => ({
          status: 400,
          body: {
            success: false,
            error: [
              {
                code: 2019,
                message: "Compatibility endpoint: responses is not supported.",
              },
            ],
          },
        }),
      ],
      ["502 Bad gateway", () => ({ status: 502, body: "Bad gateway" })],
      // A chat-shaped reply: the model ran, and its answers were dropped.
      [
        "the model gave no usable answer",
        () => ({ body: { object: "chat.completion", choices: [] } }),
      ],
      ["the model gave no usable answer", () => ({ body: "not json" })],
      [
        "the model gave no usable answer",
        () => ({
          body: { answers: { priority: { probabilities: { low: 7 } } } },
        }),
      ],
      ["fetch failed", () => new Error("fetch failed")],
    ];
    for (const [why, reply] of cases) {
      const { fetcher } = gateway(reply);
      const result = await runTriage(
        registry([], async () => says(0.9), gatewayLogin),
        job,
        fetcher,
      );
      expect(result.low).toEqual({});
      expect(result.error).toBe(`Pi's Cloudflare AI Gateway login: ${why}`);
    }
  });

  it("leaves out a gateway login it cannot use", async () => {
    const unusable: (ProviderLogin | Error)[] = [
      { auth: { headers: {} }, env: gatewayLogin.env },
      { auth: gatewayLogin.auth, env: { CLOUDFLARE_GATEWAY_ID: "gw" } },
      { auth: gatewayLogin.auth, env: { CLOUDFLARE_ACCOUNT_ID: "acct" } },
      new Error("the credential store is locked"),
    ];
    for (const login of unusable) {
      const { requests, fetcher } = gateway(() => ({
        body: { answers: says(0.9).answers },
      }));
      const result = await runTriage(
        registry([], async () => says(0.9), login),
        job,
        fetcher,
      );
      expect(result.error).toMatch(/Pi has no Clef model it can use/);
      expect(requests).toEqual([]);
    }
  });
});
