// Synthesis: a short summary per sub-question, written from verified claims.
// The model sees each claim with only the passages that claim cites; passages
// no surviving claim cites are never sent. Every summary line must list the
// claims it restates, and any number in it must appear in those claims.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { extractJson, type LlmClient } from "../llm.js";
import { log } from "../log.js";
import type { Claim, Conflict, Finding, Gap, Passage, Plan, SubQuery } from "../schemas.js";

const SynthOutput = z.object({
  lines: z.array(z.object({ text: z.string().min(1), claims: z.array(z.string()).min(1) })).max(5),
  disagreements: z.array(z.object({ claims: z.array(z.string()).min(2), description: z.string().min(1) })).max(5).default([]),
});

const SYNTH_SYSTEM = [
  "You summarize verified claims for one research sub-question, in at most 5 short lines.",
  "Use only the claims and passages given. Each line lists the claim ids it restates. Keep each source's wording and attribution.",
  "Do not interpret, rank sources, or reconcile differences. If claims disagree in how they read the evidence, list that under disagreements instead of choosing.",
  'Reply with JSON only: {"lines":[{"text":"...","claims":["c1"]}],"disagreements":[{"claims":["c1","c2"],"description":"..."}]}',
].join("\n");

/** The claims for one sub-question, each with only its own cited passages. */
export function synthesisInput(sq: SubQuery, claims: Claim[], passages: ReadonlyMap<string, Passage>): string {
  const blocks = claims.map((c) => {
    const cited = c.passage_ids.map((id) => passages.get(id)).filter((p): p is Passage => p !== undefined);
    const quotes = c.quotes.map((q) => `  quote: "${q.text}"`).join("\n");
    const body = cited.map((p) => `  passage (${p.locator.value})${p.is_ocr ? " [OCR]" : ""}: ${p.text}`).join("\n");
    return `${c.id} [${c.confidence}]: ${c.statement}\n${quotes}\n${body}`;
  });
  return `Sub-question ${sq.id}: ${sq.text}\n\nClaims:\n${blocks.join("\n\n")}`;
}

const numbers = (text: string) => text.match(/\d{2,}/g) ?? [];

/** Rejects lines that cite unknown claims or carry numbers their claims do not. */
function checkLine(text: string, ids: string[], byId: ReadonlyMap<string, Claim>): string | null {
  const cited = ids.map((id) => byId.get(id));
  if (cited.some((c) => !c)) return `unknown claim id in ${ids.join(", ")}`;
  const source = cited.map((c) => `${c!.statement} ${c!.quotes.map((q) => q.text).join(" ")}`).join(" ");
  const missing = numbers(text).filter((n) => !source.includes(n));
  return missing.length > 0 ? `numbers not in the cited claims: ${missing.join(", ")}` : null;
}

export async function synthesize(
  llm: LlmClient,
  plan: Plan,
  claims: Claim[],
  passages: ReadonlyMap<string, Passage>,
  runId: string = randomUUID(),
): Promise<{ findings: Finding[]; conflicts: Conflict[]; gaps: Gap[] }> {
  const findings: Finding[] = [];
  const conflicts: Conflict[] = [];
  const gaps: Gap[] = [];

  for (const sq of plan.sub_questions) {
    const own = claims.filter((c) => c.sub_question_ids?.includes(sq.id));
    if (own.length === 0) {
      gaps.push({ kind: "thin_evidence", message: `No verified claims answer: ${sq.text}`, sub_question_id: sq.id });
      continue;
    }
    if (own.length === 1) {
      gaps.push({ kind: "thin_evidence", message: `Only one verified claim answers: ${sq.text}`, sub_question_id: sq.id });
      continue;
    }
    const byId = new Map(own.map((c) => [c.id, c]));
    const user = synthesisInput(sq, own, passages);
    let prompt = user;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const out = SynthOutput.parse(extractJson(await llm.complete({ task: "synthesize", system: SYNTH_SYSTEM, user: prompt, temperature: 0 })));
        const problems = [
          ...out.lines.map((l) => checkLine(l.text, l.claims, byId)),
          ...out.disagreements.map((d) => checkLine(d.description, d.claims, byId)),
        ].filter((p): p is string => p !== null);
        if (problems.length > 0) throw new Error(problems.join("; "));
        for (const l of out.lines) findings.push({ sub_question_id: sq.id, text: l.text, claim_ids: [...new Set(l.claims)] });
        for (const d of out.disagreements) {
          const ids = [...new Set(d.claims)];
          if (new Set(ids.map((id) => byId.get(id)!.record_id)).size < 2) continue;
          conflicts.push({ id: `ki${conflicts.length + 1}`, run_id: runId, claim_ids: ids, dimension: "interpretation", description: d.description });
        }
        break;
      } catch (err) {
        const problem = err instanceof Error ? err.message : String(err);
        log.warn("synthesis output invalid", { sub_question: sq.id, attempt, problem });
        // After two invalid replies the claims still appear in the report, just without a summary.
        prompt = `${user}\n\nYour previous reply was invalid: ${problem}\nReply again with JSON only.`;
      }
    }
  }
  return { findings, conflicts, gaps };
}
