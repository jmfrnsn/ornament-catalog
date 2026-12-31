// Verification, separate from drafting. Code checks what code can: quotes
// are exact substrings, values come from quotes, and a place of making never
// rests on a nationality, a maker's name, or a depicted place. Then the LLM
// checks each claim against only the passages it cites. Failing claims are
// downgraded or dropped, and every drop is reported in Gaps.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { extractJson, type LlmClient } from "../llm.js";
import { log } from "../log.js";
import { Claim, type Confidence, type Gap, type Passage } from "../schemas.js";
import type { DraftClaim } from "./extract.js";

type Level = z.infer<typeof Confidence>;
const RANK: Record<Level, number> = { unsupported: 0, partial: 1, supported: 2 };
const lower = (a: Level, b: Level): Level => (RANK[a] <= RANK[b] ? a : b);

/**
 * The exact passage substring a quote refers to, or null. Only whitespace may
 * differ (models often fold OCR line breaks); the returned text is always cut
 * from the passage, so it stays verbatim.
 */
export function locateQuote(passageText: string, quote: string): string | null {
  if (passageText.includes(quote)) return quote;
  const words = quote.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const pattern = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "u");
  return passageText.match(pattern)?.[0] ?? null;
}

export type PlaceBasis = "stated" | "nationality" | "depicted" | "published";

const NATIONALITY_FIELD = /(nationality|culture|displaybio|artistdisplayname|constituents\[\d+\]\.name|artistmakerperson\[\d+\]\.name|creators?\b)/i;
const DEPICTED_FIELD = /(subject|depict|tags|(^|\.)title\b|content_?subject)/i;
const DEPICTED_CONTEXT = /association:\s*(depicted|subject)/i;
const PUBLISHED_CONTEXT = /association:\s*published/i;
const PUBLISHED_FIELD = /(publisher|imprint|place_of_publication|publication_place)/i;

/** What kind of evidence a passage is for a place of making. */
export function placeBasis(p: Passage): PlaceBasis {
  const [path = "", ...rest] = p.locator.value.split(" (");
  const context = rest.join(" (");
  if (PUBLISHED_CONTEXT.test(context) || PUBLISHED_FIELD.test(path)) return "published";
  if (DEPICTED_CONTEXT.test(context) || DEPICTED_FIELD.test(path)) return "depicted";
  if (NATIONALITY_FIELD.test(path) || /^anonymous,\s/i.test(p.text.trim())) return "nationality";
  return "stated";
}

interface Checked {
  draft: DraftClaim;
  confidence: Level;
  notes: string[];
}

/** Deterministic checks. Returns null (and a gap) for a claim that must be dropped. */
export function checkDraft(draft: DraftClaim, passages: ReadonlyMap<string, Passage>): { checked?: Checked; gap?: Gap } {
  const notes: string[] = [];
  let confidence: Level = "supported";
  const drop = (why: string): { gap: Gap } => ({ gap: { kind: "dropped_claim", message: `Dropped "${draft.statement}": ${why}` } });

  const quotes = draft.quotes.flatMap((q) => {
    const p = passages.get(q.passage_id);
    const exact = p ? locateQuote(p.text, q.text) : null;
    return exact ? [{ passage_id: q.passage_id, text: exact }] : [];
  });
  if (quotes.length === 0) return drop("no quote is an exact substring of its passage");
  if (quotes.length < draft.quotes.length) {
    confidence = "partial";
    notes.push(`${draft.quotes.length - quotes.length} quote(s) not found verbatim and removed`);
  }
  const cited = [...new Set(quotes.map((q) => q.passage_id))].map((id) => passages.get(id)!);
  let type = draft.type;

  if (type === "place_made") {
    const bases = cited.map(placeBasis);
    if (!bases.includes("stated")) {
      if (bases.includes("published")) {
        type = "place_published";
        notes.push("the source gives this place for publication, not making");
      } else if (bases.includes("depicted")) {
        return { gap: { kind: "unsupported_field", message: `Dropped "${draft.statement}": a depicted or subject place cannot support where it was made` } };
      } else {
        return { gap: { kind: "unsupported_field", message: `Dropped "${draft.statement}": a nationality or maker field cannot support where it was made` } };
      }
    }
  }

  // A value is kept only when it appears in a quote, so conflicts compare source text.
  const quoted = quotes.map((q) => q.text.toLowerCase()).join("\n");
  const value = draft.value && quoted.includes(draft.value.toLowerCase()) ? draft.value : null;
  if (draft.value && !value) notes.push("claimed value not found in the quotes and removed");

  if (cited.every((p) => p.is_ocr)) {
    confidence = lower(confidence, "partial");
    notes.push("rests only on machine OCR, which may contain recognition errors");
  }

  return { checked: { draft: { ...draft, type, value, quotes, passage_ids: cited.map((p) => p.id) }, confidence, notes } };
}

const VerifierOutput = z.object({
  results: z.array(z.object({ id: z.string(), verdict: z.enum(["supported", "partial", "unsupported"]), reason: z.string().optional() })),
});

const VERIFY_SYSTEM = [
  "You check claims against source passages. For each claim you see only the passages it cites.",
  "supported: the passages state the claim. partial: they state part of it, or the claim adds wording they do not support. unsupported: they do not state it.",
  "Judge only the text shown. Do not use outside knowledge.",
  'Reply with JSON only: {"results":[{"id":"k1","verdict":"supported","reason":"..."}]}',
].join("\n");

function verifierPrompt(batch: Checked[], passages: ReadonlyMap<string, Passage>): string {
  return batch
    .map((c, i) => {
      const cited = c.draft.passage_ids.map((id) => passages.get(id)!);
      const body = cited.map((p) => `Passage (${p.locator.value})${p.is_ocr ? " [OCR]" : ""}:\n${p.text}`).join("\n\n");
      return `Claim k${i + 1}: ${c.draft.statement}\n${body}`;
    })
    .join("\n\n---\n\n");
}

/** Asks the model to grade one record's claims. Unreadable replies leave claims at most "partial". */
async function llmVerdicts(llm: LlmClient, batch: Checked[], passages: ReadonlyMap<string, Passage>): Promise<Map<number, { verdict: Level; reason?: string }>> {
  const user = verifierPrompt(batch, passages);
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const parsed = VerifierOutput.parse(extractJson(await llm.complete({ task: "verify", system: VERIFY_SYSTEM, user, temperature: 0 })));
      const out = new Map<number, { verdict: Level; reason?: string }>();
      for (const r of parsed.results) {
        const i = Number(r.id.replace(/^k/, "")) - 1;
        if (Number.isInteger(i) && i >= 0 && i < batch.length) out.set(i, { verdict: r.verdict, reason: r.reason });
      }
      return out;
    } catch (err) {
      log.warn("verifier output invalid", { attempt, problem: err instanceof Error ? err.message : String(err) });
    }
  }
  return new Map();
}

export async function verifyClaims(llm: LlmClient | null, drafts: DraftClaim[], passages: ReadonlyMap<string, Passage>, runId: string = randomUUID()): Promise<{ claims: Claim[]; gaps: Gap[] }> {
  const gaps: Gap[] = [];
  const checked: Checked[] = [];
  for (const d of drafts) {
    const r = checkDraft(d, passages);
    if (r.gap) gaps.push(r.gap);
    else if (r.checked) checked.push(r.checked);
  }

  // One verifier call per record: a claim is never graded beside another record's passages.
  const byRecord = new Map<string, Checked[]>();
  for (const c of checked) byRecord.set(c.draft.record_id, [...(byRecord.get(c.draft.record_id) ?? []), c]);
  const kept: Checked[] = [];
  for (const batch of byRecord.values()) {
    // Without a model, rule claims keep the result of the code checks above.
    if (!llm) {
      kept.push(...batch);
      continue;
    }
    const verdicts = await llmVerdicts(llm, batch, passages);
    batch.forEach((c, i) => {
      const v = verdicts.get(i);
      if (!v) {
        c.confidence = lower(c.confidence, "partial");
        c.notes.push("the verifier gave no verdict");
      } else if (v.verdict === "unsupported") {
        gaps.push({ kind: "dropped_claim", message: `Dropped "${c.draft.statement}": the verifier found the passages do not state it${v.reason ? ` (${v.reason})` : ""}` });
        return;
      } else {
        c.confidence = lower(c.confidence, v.verdict);
        if (v.verdict === "partial" && v.reason) c.notes.push(`verifier: ${v.reason}`);
      }
      kept.push(c);
    });
  }

  const claims = kept.map((c, i) =>
    Claim.parse({
      id: `c${i + 1}`,
      run_id: runId,
      statement: c.draft.statement,
      passage_ids: c.draft.passage_ids,
      quotes: c.draft.quotes,
      confidence: c.confidence,
      notes: c.notes.length > 0 ? c.notes.join("; ") : null,
      record_id: c.draft.record_id,
      type: c.draft.type,
      subject: c.draft.subject,
      value: c.draft.value,
      sub_question_ids: c.draft.sub_question_ids,
    }),
  );
  return { claims, gaps };
}
