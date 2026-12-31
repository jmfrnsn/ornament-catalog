import type { Config } from "./config.js";
import { backoffDelay, DEFAULT_BACKOFF, isRetryableStatus, parseRetryAfter, type BackoffOptions } from "./http/backoff.js";
import { log, redact } from "./log.js";

export interface LlmRequest {
  /** Short label for logs and mock routing, e.g. "plan", "synthesize", "verify". */
  task: string;
  system: string;
  user: string;
  temperature?: number;
}

/** Every model call in the pipeline goes through this interface. */
export interface LlmClient {
  readonly provider: string;
  complete(req: LlmRequest): Promise<string>;
}

export type MockResponder = (req: LlmRequest) => string | Promise<string>;

export class MockLlm implements LlmClient {
  readonly provider = "mock";
  readonly calls: LlmRequest[] = [];

  constructor(private readonly respond: MockResponder) {}

  async complete(req: LlmRequest): Promise<string> {
    this.calls.push(req);
    return this.respond(req);
  }
}

export interface ProviderOptions {
  model: string;
  apiKey: string;
  baseUrl?: string;
  maxRetries: number;
  timeoutMs?: number;
  maxTokens?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  backoff?: BackoffOptions;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** POST with exponential backoff and jitter on 429 and 5xx, and a hard retry cap. */
async function postJson(url: string, headers: Record<string, string>, body: unknown, opts: ProviderOptions): Promise<unknown> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? realSleep;
  const random = opts.random ?? Math.random;
  let last = "no attempt made";
  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      });
      text = await res.text();
    } catch (err) {
      last = `network error: ${err instanceof Error ? err.name : "unknown"}`;
      if (attempt === opts.maxRetries) break;
      await sleep(backoffDelay(attempt, random, opts.backoff ?? DEFAULT_BACKOFF));
      continue;
    }
    if (res.ok) {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new LlmError(`LLM response from ${new URL(url).host} was not JSON`, res.status);
      }
    }
    // Error bodies can echo request details, so they are redacted and cut short.
    last = `HTTP ${res.status}: ${redact(text.slice(0, 300))}`;
    if (!isRetryableStatus(res.status)) throw new LlmError(`LLM request failed, ${last}`, res.status);
    if (attempt === opts.maxRetries) break;
    const wait = Math.max(backoffDelay(attempt, random, opts.backoff ?? DEFAULT_BACKOFF), parseRetryAfter(res.headers.get("retry-after"), Date.now()) ?? 0);
    log.warn("retrying LLM request", { host: new URL(url).host, attempt: attempt + 1, waitMs: wait, status: res.status });
    await sleep(wait);
  }
  throw new LlmError(`LLM request gave up after ${opts.maxRetries + 1} attempts (last: ${last})`);
}

/** Any endpoint that speaks the OpenAI chat completions format. */
export class OpenAiCompatibleLlm implements LlmClient {
  readonly provider = "openai";
  constructor(private readonly opts: ProviderOptions) {}

  async complete(req: LlmRequest): Promise<string> {
    const base = (this.opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    const body = await postJson(
      `${base}/chat/completions`,
      { authorization: `Bearer ${this.opts.apiKey}` },
      {
        model: this.opts.model,
        temperature: req.temperature ?? 0,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
      },
      this.opts,
    );
    const content = (body as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new LlmError("OpenAI-compatible response had no message content");
    return content;
  }
}

export class AnthropicLlm implements LlmClient {
  readonly provider = "anthropic";
  constructor(private readonly opts: ProviderOptions) {}

  async complete(req: LlmRequest): Promise<string> {
    const base = (this.opts.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
    const body = await postJson(
      `${base}/v1/messages`,
      { "x-api-key": this.opts.apiKey, "anthropic-version": "2023-06-01" },
      {
        model: this.opts.model,
        max_tokens: this.opts.maxTokens ?? 4_096,
        temperature: req.temperature ?? 0,
        system: req.system,
        messages: [{ role: "user", content: req.user }],
      },
      this.opts,
    );
    const blocks = (body as { content?: Array<{ type?: string; text?: unknown }> }).content ?? [];
    const text = blocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("");
    if (!text) throw new LlmError("Anthropic response had no text content");
    return text;
  }
}

export function createLlm(
  cfg: Pick<Config, "LLM_PROVIDER" | "LLM_MODEL" | "LLM_API_KEY" | "LLM_BASE_URL" | "HTTP_MAX_RETRIES">,
  mock?: MockResponder,
  extra: Partial<ProviderOptions> = {},
): LlmClient {
  if (cfg.LLM_PROVIDER === "mock") {
    if (!mock) throw new Error("LLM_PROVIDER=mock needs a responder; set a real provider in .env for live runs");
    return new MockLlm(mock);
  }
  if (!cfg.LLM_API_KEY || !cfg.LLM_MODEL) {
    throw new Error(`LLM_PROVIDER=${cfg.LLM_PROVIDER} requires LLM_API_KEY and LLM_MODEL`);
  }
  const opts: ProviderOptions = { model: cfg.LLM_MODEL, apiKey: cfg.LLM_API_KEY, baseUrl: cfg.LLM_BASE_URL, maxRetries: cfg.HTTP_MAX_RETRIES, ...extra };
  return cfg.LLM_PROVIDER === "anthropic" ? new AnthropicLlm(opts) : new OpenAiCompatibleLlm(opts);
}

/** The first JSON object or array in a model reply, tolerating a Markdown code fence. */
export function extractJson(reply: string): unknown {
  const fenced = reply.match(/```(?:json)?\s*([\s\S]*?)```/);
  const text = (fenced ? fenced[1]! : reply).trim();
  const start = text.search(/[[{]/);
  if (start < 0) throw new Error("reply contained no JSON");
  const open = text[start]!;
  const close = open === "{" ? "}" : "]";
  const end = text.lastIndexOf(close);
  if (end <= start) throw new Error("reply contained incomplete JSON");
  return JSON.parse(text.slice(start, end + 1)) as unknown;
}
