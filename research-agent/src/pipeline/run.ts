// One research run, end to end. Each stage's output is kept on the result so
// the report, the JSON export, storage and the catalog review all read the
// same data.
import { randomUUID } from "node:crypto";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { Config } from "../config.js";
import { configSnapshot } from "../config.js";
import type { LlmClient } from "../llm.js";
import { log } from "../log.js";
import { assertProvenance } from "../provenance.js";
import { relateImpressions } from "../related.js";
import type { Claim, Conflict, Finding, Gap, Passage, Plan, RelatedLink, Run, SourceRecord } from "../schemas.js";
import { detectConflicts } from "./conflicts.js";
import { dedupe, type RecordGroup } from "./dedupe.js";
import { collectPassages, extractClaims, type DraftClaim } from "./extract.js";
import { retrieve } from "./retrieve.js";
import { extractByRules, rulesPlan, titleMatchesSearch } from "./rules.js";
import { synthesize } from "./synthesize.js";
import { verifyClaims } from "./verify.js";

export interface RunResult {
  run: Run;
  /** "rules" when no AI model was used: claims are read from museum record fields. */
  mode: "model" | "rules";
  plan: Plan;
  groups: RecordGroup[];
  /** Passages read for each group, keyed by the group's record id. */
  passages: Passage[];
  claims: Claim[];
  findings: Finding[];
  conflicts: Conflict[];
  related: RelatedLink[];
  gaps: Gap[];
}

export interface RunOptions {
  plan: Plan;
  registry: AdapterRegistry;
  /** null runs the no-key mode: museum fields by rules, no summaries. */
  llm: LlmClient | null;
  config: Config;
  runId?: string;
  now?: () => Date;
}

export async function runPipeline(opts: RunOptions): Promise<RunResult> {
  const { plan, registry, llm, config } = opts;
  const runId = opts.runId ?? randomUUID();
  const now = opts.now ?? (() => new Date());
  const gaps: Gap[] = [];
  const mode = llm ? "model" : "rules";
  // Without a model, only sources the rules can read are searched; the plan itself is kept for the report.
  const searchPlan = llm ? plan : rulesPlan(plan).plan;
  if (!llm) gaps.push(...rulesPlan(plan).gaps);

  const retrieved = await retrieve(searchPlan, registry, config.TOP_N_PER_SUBQUERY);
  gaps.push(...retrieved.gaps);
  const seedRecordId = plan.seed ? retrieved.records.find((r) => r.sub_question_ids.length === 0)?.record.id : undefined;
  let groups = dedupe(retrieved.records, registry);
  if (!llm) {
    const isSeed = (g: RecordGroup) => g.members.some((m) => m.id === seedRecordId);
    const seedTitle = groups.find(isSeed)?.record.title;
    const searchesFor = (g: RecordGroup) => plan.sub_questions.filter((sq) => g.sub_question_ids.includes(sq.id));
    const kept = groups.filter((g) => isSeed(g) || titleMatchesSearch(g.record.title, searchesFor(g), seedTitle));
    if (kept.length < groups.length) {
      gaps.push({ kind: "needs_model", message: `${groups.length - kept.length} search result(s) not read: their titles share fewer than two words with the search or the catalog entry, and without an AI model nothing else checks relevance` });
    }
    groups = kept;
  }
  log.info("retrieved", { records: retrieved.records.length, groups: groups.length });

  const collected = await collectPassages(groups, plan, registry, {
    maxRecords: config.MAX_RECORDS_PER_RUN,
    maxPassagesPerRecord: config.MAX_PASSAGES_PER_RECORD,
    seedRecordId,
  });
  gaps.push(...collected.gaps);
  const passages = collected.items.flatMap((i) => i.passages);
  const passageById = new Map(passages.map((p) => [p.id, p]));

  const drafts: DraftClaim[] = [];
  for (const item of collected.items) {
    if (!llm) {
      drafts.push(...extractByRules(item));
      continue;
    }
    const out = await extractClaims(llm, item);
    drafts.push(...out.drafts);
    gaps.push(...out.gaps);
  }

  const verified = await verifyClaims(llm, drafts, passageById, runId);
  gaps.push(...verified.gaps);
  const claims = verified.claims;
  // The hard rule, checked once more on what will be reported and stored.
  assertProvenance(claims, passages);

  const records = new Map(groups.map((g) => [g.record.id, g.record]));
  const passagesByRecord = new Map<string, Passage[]>();
  for (const item of collected.items) passagesByRecord.set(item.group.record.id, item.passages);
  const related = relateImpressions(collected.items.map((i) => i.group.record), passagesByRecord);

  const synth = llm ? await synthesize(llm, plan, claims, passageById, runId) : { findings: [], conflicts: [], gaps: [] };
  gaps.push(...synth.gaps);
  const conflicts = [...detectConflicts(claims, records, related, runId), ...synth.conflicts].map((c, i) => ({ ...c, id: `k${i + 1}` }));

  if (claims.length < 3) {
    gaps.push({ kind: "thin_evidence", message: `Only ${claims.length} claim(s) survived verification. Evidence for this question is thin.` });
  }

  const run: Run = { id: runId, question: plan.question, sub_questions: plan.sub_questions, created_at: now().toISOString(), config: configSnapshot(config) };
  return { run, mode, plan, groups, passages, claims, findings: synth.findings, conflicts, related, gaps };
}

/** Records that at least one claim cites, in first-cited order. */
export function citedRecords(result: Pick<RunResult, "claims" | "groups">): SourceRecord[] {
  const byId = new Map(result.groups.map((g) => [g.record.id, g.record]));
  const ids = [...new Set(result.claims.map((c) => c.record_id).filter((id): id is string => id !== undefined))];
  return ids.map((id) => byId.get(id)).filter((r): r is SourceRecord => r !== undefined);
}
