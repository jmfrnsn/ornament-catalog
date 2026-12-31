import type { Config } from "./config.js";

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

export function createLlm(cfg: Pick<Config, "LLM_PROVIDER" | "LLM_MODEL" | "LLM_API_KEY">, mock?: MockResponder): LlmClient {
  if (cfg.LLM_PROVIDER === "mock") {
    if (!mock) throw new Error("LLM_PROVIDER=mock needs a responder; set a real provider in .env for live runs");
    return new MockLlm(mock);
  }
  if (!cfg.LLM_API_KEY || !cfg.LLM_MODEL) {
    throw new Error(`LLM_PROVIDER=${cfg.LLM_PROVIDER} requires LLM_API_KEY and LLM_MODEL`);
  }
  // Real providers land with the plan stage (milestone 5).
  throw new Error(`LLM provider "${cfg.LLM_PROVIDER}" is not implemented yet`);
}
