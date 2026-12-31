import { existsSync } from "node:fs";
import { z } from "zod";

export const MAX_RETRIES_CEILING = 6;

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());

const ConfigSchema = z.object({
  CONTACT_EMAIL: z.string().email(),
  USER_AGENT_APP: z.preprocess(emptyToUndefined, z.string().default("provenance-agent/0.1")),

  OPENALEX_API_KEY: optionalString,
  OPENALEX_MAILTO: z.preprocess(emptyToUndefined, z.string().email().optional()),

  LLM_PROVIDER: z.preprocess(emptyToUndefined, z.enum(["none", "openai", "anthropic", "mock"]).default("none")),
  LLM_MODEL: optionalString,
  LLM_API_KEY: optionalString,
  LLM_BASE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),

  SUPABASE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  SUPABASE_SERVICE_ROLE_KEY: optionalString,

  CACHE_DIR: z.preprocess(emptyToUndefined, z.string().default(".cache/http")),
  CACHE_TTL_HOURS: z.preprocess(emptyToUndefined, z.coerce.number().positive().default(168)),
  HTTP_TIMEOUT_MS: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(30_000)),
  HTTP_MAX_RETRIES: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).max(MAX_RETRIES_CEILING).default(4),
  ),

  /** The ornament catalog's exported data, read only. Relative to this package. */
  CATALOG_DIR: z.preprocess(emptyToUndefined, z.string().default("../data/ornaments")),

  RUNS_DIR: z.preprocess(emptyToUndefined, z.string().default("runs")),
  /** Catalog review files from --source runs. Never applied to the catalog automatically. */
  EXPORTS_DIR: z.preprocess(emptyToUndefined, z.string().default("exports")),
  TOP_N_PER_SUBQUERY: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(50).default(5)),
  /** Records read and sent to the model per run, to bound LLM calls. */
  MAX_RECORDS_PER_RUN: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(200).default(25)),
  MAX_PASSAGES_PER_RECORD: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(200).default(40)),
  LOG_LEVEL: z.preprocess(emptyToUndefined, z.enum(["debug", "info", "warn", "error"]).default("info")),
});

export type Config = z.infer<typeof ConfigSchema>;

/** Keys whose values must never appear in logs, run snapshots, or cache files. */
export const SECRET_KEYS = ["OPENALEX_API_KEY", "LLM_API_KEY", "SUPABASE_SERVICE_ROLE_KEY"] as const;

export function parseConfig(env: Record<string, string | undefined>): Config {
  const result = ConfigSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${problems}. See .env.example.`);
  }
  return result.data;
}

/** Loads `.env` (if present) into process.env, then validates. */
export function loadConfig(envFile = ".env"): Config {
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  return parseConfig(process.env);
}

export function secretValues(cfg: Config): string[] {
  return SECRET_KEYS.map((k) => cfg[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
}

/** Config as stored on a Run: each secret becomes a presence flag, never its value. */
export function configSnapshot(cfg: Config): Record<string, unknown> {
  const snapshot: Record<string, unknown> = { ...cfg };
  for (const key of SECRET_KEYS) snapshot[key] = cfg[key] ? "[set]" : "[unset]";
  return snapshot;
}

export function userAgent(cfg: Pick<Config, "USER_AGENT_APP" | "CONTACT_EMAIL">): string {
  return `${cfg.USER_AGENT_APP} (provenance-first research agent; mailto:${cfg.CONTACT_EMAIL})`;
}
