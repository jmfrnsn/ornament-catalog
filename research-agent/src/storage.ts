// Saving a run: always to runs/<run_id>.json, and to Supabase when it is
// configured. Database ids for claims and conflicts are prefixed with the run
// id, because "c1" repeats across runs.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import type { Config } from "./config.js";
import type { RunResult } from "./pipeline/run.js";
import type { RecordDate } from "./schemas.js";

export function writeRunJson(dir: string, result: RunResult): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${result.run.id}.json`);
  writeFileSync(path, JSON.stringify(result, null, 2) + "\n");
  return path;
}

function dateBounds(d: RecordDate | null): { date_start: string | null; date_end: string | null } {
  if (!d) return { date_start: null, date_end: null };
  return typeof d === "string" ? { date_start: d, date_end: d } : { date_start: d.start, date_end: d.end };
}

export type Rows = Record<string, Array<Record<string, unknown>>>;

/** Rows per table, in insert order. Pure, so tests can check them without a database. */
export function toRows(result: RunResult): Rows {
  const runId = result.run.id;
  const cid = (id: string) => `${runId}:${id}`;
  // A passage from a merged record's second scan is stored under the merged record.
  const groupOf = new Map<string, string>();
  for (const g of result.groups) for (const m of g.members) groupOf.set(m.id, g.record.id);

  const runRecords: Array<Record<string, unknown>> = [];
  for (const sq of result.plan.sub_questions) {
    result.groups.filter((g) => g.sub_question_ids.includes(sq.id)).forEach((g, rank) => runRecords.push({ run_id: runId, sub_query_id: sq.id, record_id: g.record.id, rank }));
  }

  return {
    runs: [{ id: runId, question: result.run.question, created_at: result.run.created_at, config: result.run.config }],
    sub_queries: result.plan.sub_questions.map((sq, position) => ({
      run_id: runId,
      id: sq.id,
      position,
      text: sq.text,
      route: sq.route,
      keywords: sq.keywords,
      date_start: sq.date_range?.start ?? null,
      date_end: sq.date_range?.end ?? null,
      place: sq.place ?? null,
      maker: sq.maker ?? null,
    })),
    source_records: result.groups.map(({ record: r }) => ({
      id: r.id,
      source_id: r.source_id,
      title: r.title,
      creators: r.creators,
      ...dateBounds(r.date),
      date_text: r.date_text,
      place_text: r.place_text,
      url: r.url,
      doi: r.doi,
      open_access_url: r.open_access_url,
      image_url: r.image_url,
      rights: r.rights,
      source_links: r.source_links,
      raw_metadata: r.raw_metadata,
      retrieved_at: r.retrieved_at,
    })),
    run_records: runRecords,
    passages: result.passages.map((p) => ({
      id: p.id,
      record_id: groupOf.get(p.record_id) ?? p.record_id,
      text: p.text,
      locator_kind: p.locator.kind,
      locator_value: p.locator.value,
      char_start: p.char_offsets.start,
      char_end: p.char_offsets.end,
      is_ocr: p.is_ocr,
      retrieved_from: p.retrieved_from,
    })),
    claims: result.claims.map((c) => ({
      id: cid(c.id),
      run_id: runId,
      statement: c.statement,
      confidence: c.confidence,
      notes: c.notes,
      record_id: c.record_id ?? null,
      claim_type: c.type ?? null,
      subject: c.subject ?? null,
      value: c.value ?? null,
      sub_question_ids: c.sub_question_ids ?? [],
    })),
    claim_passages: result.claims.flatMap((c) => c.passage_ids.map((passage_id) => ({ claim_id: cid(c.id), passage_id }))),
    claim_quotes: result.claims.flatMap((c) => c.quotes.map((q) => ({ claim_id: cid(c.id), passage_id: q.passage_id, quote: q.text }))),
    conflicts: result.conflicts.map((k) => ({ id: cid(k.id), run_id: runId, dimension: k.dimension, description: k.description })),
    conflict_claims: result.conflicts.flatMap((k) => k.claim_ids.map((id) => ({ conflict_id: cid(k.id), claim_id: cid(id) }))),
    related_links: result.related.map((l) => ({ id: l.id, run_id: runId, kind: l.kind, record_a: l.record_ids[0], record_b: l.record_ids[1], basis: l.basis, evidence: l.evidence })),
    findings: result.findings.map((f, position) => ({ run_id: runId, sub_question_id: f.sub_question_id, position, text: f.text, claim_ids: f.claim_ids.map(cid) })),
    gaps: result.gaps.map((g) => ({ run_id: runId, kind: g.kind, message: g.message, source_id: g.source_id ?? null, sub_question_id: g.sub_question_id ?? null })),
  };
}

/** The part of the Supabase client this module uses, so tests can pass a fake. */
export interface TableWriter {
  from(table: string): {
    upsert(rows: Array<Record<string, unknown>>, opts: { onConflict?: string; ignoreDuplicates?: boolean }): PromiseLike<{ error: { message: string } | null }>;
  };
}

/** Existing passages are never overwritten: quoted text is immutable, and the database enforces it too. */
const UPSERT: Record<string, { onConflict?: string; ignoreDuplicates?: boolean }> = {
  runs: { onConflict: "id" },
  sub_queries: { onConflict: "run_id,id" },
  source_records: { onConflict: "id" },
  run_records: { onConflict: "run_id,sub_query_id,record_id" },
  passages: { onConflict: "id", ignoreDuplicates: true },
  claims: { onConflict: "id" },
  claim_passages: { onConflict: "claim_id,passage_id", ignoreDuplicates: true },
  claim_quotes: {},
  conflicts: { onConflict: "id" },
  conflict_claims: { onConflict: "conflict_id,claim_id", ignoreDuplicates: true },
  related_links: { onConflict: "run_id,id" },
  findings: { onConflict: "run_id,sub_question_id,position" },
  gaps: {},
};

export async function saveRows(db: TableWriter, rows: Rows): Promise<void> {
  for (const [table, list] of Object.entries(rows)) {
    if (list.length === 0) continue;
    const { error } = await db.from(table).upsert(list, UPSERT[table] ?? {});
    // Table name and the database's message only; row contents may be long and are not logged.
    if (error) throw new Error(`Supabase insert into ${table} failed: ${error.message}`);
  }
}

export function supabaseWriter(cfg: Pick<Config, "SUPABASE_URL" | "SUPABASE_SERVICE_ROLE_KEY">, fetchImpl?: typeof fetch): TableWriter | null {
  if (!cfg.SUPABASE_URL || !cfg.SUPABASE_SERVICE_ROLE_KEY) return null;
  return createClient(cfg.SUPABASE_URL, cfg.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: fetchImpl ? { fetch: fetchImpl } : undefined,
  });
}
