// Extraction: each record's passages come from its own adapter, then the LLM
// drafts claims from one record at a time. Passage text is never changed;
// OCR passages arrive already flagged by their adapter.
import { z } from "zod";
import type { AdapterRegistry } from "../adapters/registry.js";
import { termPattern } from "../extract/spans.js";
import { extractJson, type LlmClient } from "../llm.js";
import { log } from "../log.js";
import { ClaimType, type Gap, type Passage, type Plan, type Quote, type SubQuery } from "../schemas.js";
import type { RecordGroup } from "./dedupe.js";

export interface GroupPassages {
  group: RecordGroup;
  passages: Passage[];
  /** Sub-questions this group answers. The seed record answers all of them. */
  subQuestions: SubQuery[];
}

export interface ExtractOptions {
  maxRecords: number;
  maxPassagesPerRecord: number;
  seedRecordId?: string;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function searchTerms(subQuestions: SubQuery[]): string[] {
  return [...new Set(subQuestions.flatMap((sq) => [...sq.keywords, ...(sq.maker ? [sq.maker] : [])]))];
}

/** True when some passage mentions some term. Off-topic search hits are skipped before any LLM call. */
export function mentionsAny(passages: Passage[], terms: string[]): boolean {
  const patterns = terms.flatMap((t) => t.split(/\s+/)).filter((w) => w.length >= 3).map(termPattern).filter((p): p is RegExp => p !== undefined);
  return passages.some((p) => patterns.some((re) => ((re.lastIndex = 0), re.test(p.text))));
}

/** Passages for each group from the first member whose adapter returns any. Failures become gaps. */
export async function collectPassages(groups: RecordGroup[], plan: Plan, registry: AdapterRegistry, opts: ExtractOptions): Promise<{ items: GroupPassages[]; gaps: Gap[]; skipped: number }> {
  const gaps: Gap[] = [];
  const isSeed = (g: RecordGroup) => opts.seedRecordId !== undefined && g.members.some((m) => m.id === opts.seedRecordId);
  // The seed first, then records found by more sub-questions, then retrieval order.
  const ordered = groups
    .map((g, i) => ({ g, i }))
    .sort((a, b) => Number(isSeed(b.g)) - Number(isSeed(a.g)) || b.g.sub_question_ids.length - a.g.sub_question_ids.length || a.i - b.i)
    .map((x) => x.g);

  const fetched = await Promise.all(
    ordered.map(async (group) => {
      const subQuestions = isSeed(group) ? plan.sub_questions : plan.sub_questions.filter((sq) => group.sub_question_ids.includes(sq.id));
      const terms = searchTerms(subQuestions);
      for (const member of group.members) {
        const adapter = registry.get(member.source_id);
        if (!adapter?.fetchPassages) continue;
        try {
          const passages = await adapter.fetchPassages(member, terms);
          if (passages.length > 0) return { group, subQuestions, passages, terms };
        } catch (err) {
          gaps.push({ kind: "source_error", message: `Could not read passages for "${member.title}": ${message(err)}`, source_id: member.source_id });
        }
      }
      return { group, subQuestions, passages: [] as Passage[], terms };
    }),
  );

  let skipped = 0;
  const items: GroupPassages[] = [];
  for (const f of fetched) {
    if (f.passages.length === 0) continue;
    if (!isSeed(f.group) && !mentionsAny(f.passages, f.terms)) {
      skipped++;
      continue;
    }
    if (items.length >= opts.maxRecords) {
      skipped++;
      continue;
    }
    items.push({ group: f.group, subQuestions: f.subQuestions, passages: f.passages.slice(0, opts.maxPassagesPerRecord) });
  }
  if (items.length >= opts.maxRecords && skipped > 0) {
    gaps.push({ kind: "thin_evidence", message: `Read ${opts.maxRecords} records (MAX_RECORDS_PER_RUN); others that mention the search terms were not read` });
  }
  return { items, gaps, skipped };
}

/** A claim as drafted from one record, before verification. */
export interface DraftClaim {
  record_id: string;
  statement: string;
  type: ClaimType;
  subject: string;
  value: string | null;
  passage_ids: string[];
  quotes: Quote[];
  sub_question_ids: string[];
}

const ExtractorOutput = z.object({
  claims: z
    .array(
      z.object({
        statement: z.string().min(1),
        type: ClaimType,
        subject: z.string().min(1),
        value: z.string().min(1).nullable().optional(),
        sub_questions: z.array(z.string()).min(1),
        quotes: z.array(z.object({ passage: z.string().min(1), text: z.string().min(1) })).min(1),
      }),
    )
    .max(12),
});

const EXTRACT_SYSTEM = [
  "You draft factual claims from the passages of ONE source record. You never use outside knowledge.",
  "Each claim must rest on exact quotes copied character for character from the passages, citing the passage label (P1, P2, ...).",
  "Attribute every claim to its source in the statement, e.g. 'The Met's record dates it \"1540 after\".' Do not interpret, generalize, or reconcile.",
  "type is one of: date, maker, design_source (what the work is after or copied from), place_made, place_published, number, other.",
  "place_made needs a passage that says where the object was produced. A maker's nationality or culture, or a place the work depicts, is not a place of making.",
  'subject is "record" when the claim is about this record\'s own object or text, otherwise a short name (a person, a design, a series).',
  "value is the claimed date, name, place, or number copied from the quote, or null.",
  "sub_questions lists the ids the claim helps answer. If the passages answer nothing, return no claims. Fewer, well-quoted claims are better.",
  'Reply with JSON only: {"claims":[{"statement":"...","type":"date","subject":"record","value":"...","sub_questions":["sq1"],"quotes":[{"passage":"P1","text":"..."}]}]}',
].join("\n");

export function extractionPrompt(item: GroupPassages): { user: string; labels: Map<string, Passage> } {
  const labels = new Map(item.passages.map((p, i) => [`P${i + 1}`, p]));
  const rec = item.group.record;
  const lines = [
    `Record: ${rec.source_id} "${rec.title}"`,
    "",
    "Sub-questions:",
    ...item.subQuestions.map((sq) => `- ${sq.id}: ${sq.text}`),
    "",
    "Passages:",
  ];
  for (const [label, p] of labels) {
    const flag = p.is_ocr ? " [machine OCR, may contain recognition errors]" : "";
    lines.push(`${label} (${p.locator.kind}: ${p.locator.value})${flag}:`, p.text, "");
  }
  return { user: lines.join("\n"), labels };
}

/**
 * Drafts claims for one record. A reply that cannot be parsed is retried once;
 * after that the record contributes no claims and the run says so in Gaps.
 */
export async function extractClaims(llm: LlmClient, item: GroupPassages): Promise<{ drafts: DraftClaim[]; gaps: Gap[] }> {
  const { user, labels } = extractionPrompt(item);
  const known = new Set(item.subQuestions.map((sq) => sq.id));
  let prompt = user;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const reply = await llm.complete({ task: "extract", system: EXTRACT_SYSTEM, user: prompt, temperature: 0 });
    try {
      const parsed = ExtractorOutput.parse(extractJson(reply));
      const drafts = parsed.claims.map((c): DraftClaim => {
        const quotes = c.quotes.map((q) => {
          const passage = labels.get(q.passage.trim());
          if (!passage) throw new Error(`unknown passage label ${q.passage}`);
          return { passage_id: passage.id, text: q.text };
        });
        return {
          record_id: item.group.record.id,
          statement: c.statement,
          type: c.type,
          subject: c.subject,
          value: c.value ?? null,
          passage_ids: [...new Set(quotes.map((q) => q.passage_id))],
          quotes,
          sub_question_ids: c.sub_questions.filter((id) => known.has(id)),
        };
      });
      return { drafts: drafts.filter((d) => d.sub_question_ids.length > 0), gaps: [] };
    } catch (err) {
      log.warn("extraction output invalid", { record: item.group.record.id, attempt, problem: message(err) });
      prompt = `${user}\n\nYour previous reply was invalid: ${message(err)}\nReply again with JSON only.`;
    }
  }
  return {
    drafts: [],
    gaps: [{ kind: "dropped_claim", message: `Could not draft claims for "${item.group.record.title}" (invalid model output twice)`, source_id: item.group.record.source_id }],
  };
}
