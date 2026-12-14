/**
 * A Pi extension loaded ONLY into the board's one-shot triage session. It
 * asks a classifier model (Cloudflare's Clef) whether each piece of new work
 * is low or high priority, and writes the probabilities to a file.
 *
 * Pi does this, not the board, because Pi already holds the credentials: the
 * login comes from Pi's model registry, which resolves whatever the user set
 * up for Cloudflare. The board never sees a key and has no setting for one.
 *
 * A login to Cloudflare's AI Gateway is enough: the request goes to the
 * gateway, which runs Clef for the account (see gatewayWay). A login to a
 * provider that serves Clef itself (Workers AI, OpenRouter) also works.
 *
 * The session never reaches a model turn. Every input is handled here, so
 * whatever the prompt says, the only requests made are the classifier calls
 * below, and a failure is written down instead of thrown: an exception that
 * escaped could let the prompt through to the default model.
 */
import fs from "node:fs";

/** A JSON file naming what to triage; see TriageJob. */
export const TRIAGE_JOB_ENV = "PWUI_TRIAGE_JOB";
/** Where the answer is written; see TriageResult. */
export const TRIAGE_RESULT_ENV = "PWUI_TRIAGE_RESULT";

export interface TriageJob {
  items: { key: string; state: Record<string, unknown> }[];
}

export interface TriageResult {
  /** `provider/id` of the model that answered. */
  model?: string;
  /** Chance each item is low priority, 0 to 1, by key. An item the model did
   * not answer for is left out. */
  low?: Record<string, number>;
  /** Why nothing could be answered, in words for a log. */
  error?: string;
}

// Structural types follow Pi's extension API without adding an SDK dependency.
export interface ClassifierModel {
  provider: string;
  id: string;
}

interface ClassifierAnswer {
  type?: string;
  probabilities?: Record<string, number>;
}

/** What Pi resolves for one provider's login. Only the parts read here. */
export interface ProviderLogin {
  auth?: { headers?: Record<string, string | null | undefined> };
  env?: Record<string, string | undefined>;
}

export interface ClassifierRegistry {
  /** Classifier models whose provider has a login. */
  getAvailableOfType(
    type: "classifier",
  ): readonly ClassifierModel[] | Promise<readonly ClassifierModel[]>;
  getProviderAuth(provider: string): Promise<ProviderLogin | undefined>;
  classify(
    model: ClassifierModel,
    context: {
      state: Record<string, unknown>;
      questions: Record<string, unknown>;
    },
  ): Promise<{
    answers?: Record<string, ClassifierAnswer>;
    stopReason?: string;
    errorMessage?: string;
  }>;
}

interface Pi {
  on(
    event: "input",
    handler: (
      event: unknown,
      ctx: { modelRegistry: ClassifierRegistry },
    ) => Promise<{ action: "handled" }>,
  ): void;
}

/** The one question. Its two labels are the board's two ways to run work. */
export const QUESTIONS = {
  priority: {
    type: "choice",
    instructions:
      "A software agent is about to do this work in a code repository. Is it low priority work that can simply be done, or high priority work that needs a written plan first?",
    criteria: {
      low: "Simply do it. Checking, reviewing or watching something that exists (a pull request, a build, a test run), or a small contained change where what to do is plain and a mistake is cheap to fix after review.",
      high: "Plan first. The work is large, touches several parts of a system, changes behavior that people or other code rely on, is hard to undo, or leaves real design choices open.",
    },
  },
} as const;

/** Clef first, then its smaller sibling. Nothing else is asked: this board
 * was told to use Clef, and a different model's "low" is a different bar. */
export function pickClef(
  models: readonly ClassifierModel[],
): ClassifierModel | null {
  const named = (name: string) =>
    models.find((model) => model.id === name || model.id.endsWith(`/${name}`));
  return named("clef") ?? named("clef-flash") ?? null;
}

const GATEWAY = "cloudflare-ai-gateway";
const ACCOUNT_ID = "CLOUDFLARE_ACCOUNT_ID";
const GATEWAY_ID = "CLOUDFLARE_GATEWAY_ID";
/** The header Pi's gateway login resolves to: `Bearer <key>`. */
const GATEWAY_KEY_HEADER = "cf-aig-authorization";
/** Clef as the gateway names it: the provider, then Workers AI's model ID. */
export const GATEWAY_CLEF = "workers-ai/@cf/cloudflare/clef";
/** One classifier request is well under a second. Past this it is stuck. */
const REQUEST_TIMEOUT_MS = 20_000;

/** The little of `fetch` this needs, so a test can stand in for it. */
export type Fetcher = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** One way to reach Clef, and whose login the call is made with. */
interface Way {
  /** `provider/id`, for the result. */
  model: string;
  /** For the log, when the call fails. */
  login: string;
  /** The chance of "low" for one piece of work, or why there is none. */
  ask(state: Record<string, unknown>): Promise<number | string>;
}

const NO_ANSWER = "the model gave no usable answer";

/** The chance of "low" in a System One reply, when it holds one. */
function chanceOfLow(answers: unknown): number | null {
  const chance = (answers as Record<string, ClassifierAnswer> | undefined)
    ?.priority?.probabilities?.low;
  return typeof chance === "number" && chance >= 0 && chance <= 1
    ? chance
    : null;
}

const said = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** Why the gateway refused, in its own words when it gave any. */
function refusal(status: number, text: string): string {
  let why = text.trim().slice(0, 200);
  try {
    const body = JSON.parse(text) as {
      errors?: { message?: unknown }[];
      error?: { message?: unknown }[];
      message?: unknown;
    } | null;
    const first = (body?.errors ?? body?.error)?.[0]?.message ?? body?.message;
    if (typeof first === "string" && first) why = first;
  } catch {
    // Not JSON: the text itself is the reason.
  }
  return why ? `${status} ${why}` : String(status);
}

/**
 * Clef through Cloudflare's AI Gateway, with Pi's gateway login.
 *
 * Pi's gateway provider lists no classifier models, so Pi cannot make this
 * call itself. The gateway can: its OpenAI-compatible Responses route takes a
 * Workers AI model, and passes a System One request (state, questions) and
 * its answers through unchanged. The gateway runs the model for the account,
 * so the login needs only the right to use the gateway (AI Gateway: Run),
 * which every gateway login has. Workers AI's own REST routes are a different
 * door: they want a token that may run Workers AI models directly, and a
 * gateway token with Workers AI Read added was still refused there.
 *
 * Cloudflare says Clef works with AI Gateway but does not document this route
 * for it. It was found by trying each route (2026-12-03). If it stops
 * answering, the ways after this one still apply.
 *
 * The questions go on the wire as written. That holds for `choice`; a `bool`
 * question would have to be sent as `noul`.
 */
async function gatewayWay(
  registry: ClassifierRegistry,
  fetcher: Fetcher,
): Promise<Way | null> {
  let login: ProviderLogin | undefined;
  try {
    login = await registry.getProviderAuth(GATEWAY);
  } catch {
    return null;
  }
  const key = Object.entries(login?.auth?.headers ?? {}).find(
    ([name]) => name.toLowerCase() === GATEWAY_KEY_HEADER,
  )?.[1];
  const accountId = login?.env?.[ACCOUNT_ID];
  const gatewayId = login?.env?.[GATEWAY_ID];
  if (typeof key !== "string" || !key || !accountId || !gatewayId) return null;
  const url = `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(accountId)}/${encodeURIComponent(gatewayId)}/compat/responses`;
  return {
    model: `${GATEWAY}/${GATEWAY_CLEF}`,
    login: "Pi's Cloudflare AI Gateway login",
    async ask(state) {
      try {
        const response = await fetcher(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [GATEWAY_KEY_HEADER]: key,
          },
          body: JSON.stringify({
            model: GATEWAY_CLEF,
            state,
            questions: QUESTIONS,
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const text = await response.text();
        if (!response.ok) return refusal(response.status, text);
        let answers: unknown;
        try {
          answers = (JSON.parse(text) as { answers?: unknown } | null)?.answers;
        } catch {
          return NO_ANSWER;
        }
        return chanceOfLow(answers) ?? NO_ANSWER;
      } catch (e) {
        return said(e);
      }
    },
  };
}

/** Clef through a Pi provider that serves it, with that provider's login. */
function ownWay(registry: ClassifierRegistry, model: ClassifierModel): Way {
  return {
    model: `${model.provider}/${model.id}`,
    login: `Pi's ${model.provider} login`,
    async ask(state) {
      try {
        const result = await registry.classify(model, {
          state,
          questions: QUESTIONS,
        });
        const chance =
          result.stopReason === "stop" ? chanceOfLow(result.answers) : null;
        return chance ?? result.errorMessage ?? NO_ANSWER;
      } catch (e) {
        return said(e);
      }
    },
  };
}

/**
 * The ways to reach Clef, best first. The gateway leads: a gateway login is
 * all it needs, and it is the login Pi's chat models already run on. A login
 * to a provider that serves Clef itself comes second.
 */
async function clefWays(
  registry: ClassifierRegistry,
  fetcher: Fetcher,
): Promise<Way[]> {
  const ways: Way[] = [];
  const viaGateway = await gatewayWay(registry, fetcher);
  if (viaGateway) ways.push(viaGateway);
  const own = pickClef(await registry.getAvailableOfType("classifier"));
  if (own) ways.push(ownWay(registry, own));
  return ways;
}

/** Items being classified at once. Each is one short request. */
const CONCURRENCY = 4;

export async function runTriage(
  registry: ClassifierRegistry,
  job: TriageJob,
  fetcher: Fetcher = fetch,
): Promise<TriageResult> {
  const ways = await clefWays(registry, fetcher);
  if (ways.length === 0) {
    return {
      error:
        "Pi has no Clef model it can use. Log in to Cloudflare's AI Gateway, Cloudflare Workers AI or OpenRouter with /login in Pi",
    };
  }
  const low: Record<string, number> = {};
  /** The first failure of each way, by its login. */
  const failures = new Map<string, string>();
  /** The way that answered last. The next item starts there. */
  let best = 0;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < job.items.length) {
      const item = job.items[cursor++]!;
      const from = best;
      for (let tries = 0; tries < ways.length; tries++) {
        const index = (from + tries) % ways.length;
        const way = ways[index]!;
        const outcome = await way.ask(item.state);
        if (typeof outcome === "number") {
          low[item.key] = outcome;
          best = index;
          break;
        }
        if (!failures.has(way.login)) failures.set(way.login, outcome);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, job.items.length) }, worker),
  );
  const answered = Object.keys(low).length > 0;
  return {
    model: ways[best]!.model,
    low,
    // Only when nothing was answered: a partial answer is still an answer.
    ...(!answered && failures.size > 0
      ? {
          error: [...failures]
            .map(([login, why]) => `${login}: ${why}`)
            .join("; "),
        }
      : {}),
  };
}

function readJob(file: string): TriageJob {
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  const items = (parsed as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error("the triage job has no items");
  return {
    items: items.filter(
      (item): item is TriageJob["items"][number] =>
        !!item &&
        typeof item === "object" &&
        typeof (item as { key?: unknown }).key === "string" &&
        typeof (item as { state?: unknown }).state === "object" &&
        (item as { state?: unknown }).state !== null,
    ),
  };
}

export default function triageExtension(pi: Pi): void {
  let done = false;
  pi.on("input", async (_event, ctx) => {
    const out = process.env[TRIAGE_RESULT_ENV];
    // Once per session, and only when the board asked. Either way the input
    // stops here.
    if (done || !out) return { action: "handled" };
    done = true;
    let result: TriageResult;
    try {
      const job = readJob(process.env[TRIAGE_JOB_ENV] ?? "");
      result = await runTriage(ctx.modelRegistry, job);
    } catch (e) {
      result = { error: e instanceof Error ? e.message : String(e) };
    }
    try {
      fs.writeFileSync(out, JSON.stringify(result), "utf8");
    } catch {
      // Nothing to tell anyone: the board reads a missing file as no answer.
    }
    return { action: "handled" };
  });
}
