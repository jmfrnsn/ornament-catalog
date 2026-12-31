// Command line entry point.
//   npm run cli -- "<question>"            plan, retrieve, and report
//   npm run cli -- --source <catalog id>   research one catalog entry
//   --dry-run                              plan only, no requests to any source
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRegistry } from "./adapters/index.js";
import type { AdapterRegistry } from "./adapters/registry.js";
import { loadCatalog, type Catalog } from "./catalog/catalog.js";
import { loadConfig, secretValues, type Config } from "./config.js";
import { HttpClient } from "./http/client.js";
import { createLlm, type LlmClient } from "./llm.js";
import { configureLogging } from "./log.js";
import { buildReviewExport } from "./export/review.js";
import { planFromQuestion, planFromSource } from "./pipeline/plan.js";
import { runPipeline } from "./pipeline/run.js";
import { renderReport } from "./report.js";
import type { Plan } from "./schemas.js";
import { saveRows, supabaseWriter, toRows, writeRunJson, type TableWriter } from "./storage.js";

export interface CliArgs {
  question?: string;
  sourceId?: string;
  dryRun: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { dryRun: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--source") {
      const id = argv[++i];
      if (!id) throw new Error("--source needs a catalog source id");
      args.sourceId = id;
    } else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
    else rest.push(a);
  }
  if (rest.length > 0) args.question = rest.join(" ");
  if (!args.question && !args.sourceId) throw new Error('Usage: cli "<question>" | --source <catalog id> [--dry-run]');
  if (args.question && args.sourceId) throw new Error("Give a question or --source, not both");
  return args;
}

export interface CliDeps {
  config: Config;
  fetchImpl?: typeof fetch;
  llm?: LlmClient;
  catalog?: Catalog;
  /** Overrides the adapters built from config, for tests. */
  registry?: AdapterRegistry;
  /** Overrides the Supabase client; null means do not save to a database. */
  db?: TableWriter | null;
  write: (text: string) => void;
  /** Status lines (file paths, save results). Defaults to write. */
  status?: (text: string) => void;
}

export function planMarkdown(plan: Plan, registry: AdapterRegistry): string {
  const lines = [`# Plan`, "", `Question: ${plan.question}`, ""];
  if (plan.seed) lines.push(`Catalog object record: ${plan.seed.source_id} ${plan.seed.external_id} (fetched directly)`, "");
  for (const sq of plan.sub_questions) {
    lines.push(`- ${sq.id}: ${sq.text}`);
    lines.push(`  Sources: ${sq.route.join(", ")}`);
    const filters = [
      `keywords: ${sq.keywords.join(", ")}`,
      sq.maker ? `maker: ${sq.maker}` : "",
      sq.date_range ? `search window: ${sq.date_range.start} to ${sq.date_range.end}` : "",
      sq.place ? `place: ${sq.place}` : "",
    ].filter(Boolean);
    lines.push(`  ${filters.join("; ")}`);
  }
  const manual = registry.manual.map((m) => m.name).join(", ");
  if (manual) lines.push("", `Manual import only (no public API): ${manual}`);
  return lines.join("\n") + "\n";
}

/** The injected model, the configured one, or null for the no-key mode. */
function modelFor(deps: CliDeps): LlmClient | null {
  if (deps.llm) return deps.llm;
  return deps.config.LLM_PROVIDER === "none" ? null : createLlm(deps.config);
}

function catalogFor(deps: CliDeps): Catalog {
  return deps.catalog ?? loadCatalog(resolve(deps.config.CATALOG_DIR));
}

export async function makePlan(args: CliArgs, registry: AdapterRegistry, deps: CliDeps): Promise<Plan> {
  if (args.sourceId) return planFromSource(catalogFor(deps), args.sourceId, registry);
  const llm = modelFor(deps);
  if (!llm) throw new Error('Open questions need an AI model. Set LLM_PROVIDER, LLM_MODEL and LLM_API_KEY in .env, or research a catalog entry with --source <id>, which works without one.');
  return planFromQuestion(llm, args.question!, registry);
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const args = parseArgs(argv);
  const registry = deps.registry ?? createRegistry(new HttpClient({ config: deps.config, fetchImpl: deps.fetchImpl }), deps.config);
  const plan = await makePlan(args, registry, deps);
  if (args.dryRun) {
    deps.write(planMarkdown(plan, registry));
    return 0;
  }
  const result = await runPipeline({ plan, registry, llm: modelFor(deps), config: deps.config });
  deps.write(renderReport(result));

  const status = deps.status ?? deps.write;
  status(`\nSaved ${writeRunJson(resolve(deps.config.RUNS_DIR), result)}\n`);
  const db = deps.db !== undefined ? deps.db : supabaseWriter(deps.config, deps.fetchImpl);
  if (db) {
    await saveRows(db, toRows(result));
    status(`Saved run ${result.run.id} to Supabase\n`);
  } else status("Supabase is not configured, so the run was saved to the JSON file only\n");

  if (args.sourceId) {
    const review = buildReviewExport(result, catalogFor(deps));
    const dir = resolve(deps.config.EXPORTS_DIR);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${result.run.id}.review.json`);
    writeFileSync(path, JSON.stringify(review, null, 2) + "\n");
    status(`Catalog review file (not applied): ${path}\n`);
  }
  return 0;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const config = loadConfig();
    configureLogging({ level: config.LOG_LEVEL, secrets: secretValues(config) });
    process.exitCode = await runCli(process.argv.slice(2), { config, write: (t) => process.stdout.write(t) });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
