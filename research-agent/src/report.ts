// The Markdown report: Findings, Conflicts, Sources, Gaps. Every claim is
// printed with its confidence, its source, and each verbatim quote.
import type { Claim, Gap, Passage, SourceRecord } from "./schemas.js";
import { RULE_SOURCES } from "./pipeline/rules.js";
import { citedRecords, type RunResult } from "./pipeline/run.js";

function quoteBlock(text: string): string {
  return text
    .split(/\r?\n|\r/)
    .map((line) => `  > ${line}`)
    .join("\n");
}

function claimLines(claim: Claim, sourceNumber: ReadonlyMap<string, number>, passages: ReadonlyMap<string, Passage>): string[] {
  const n = claim.record_id ? sourceNumber.get(claim.record_id) : undefined;
  const lines = [`- **${claim.id}** (${claim.confidence}) ${claim.statement}${n ? ` [S${n}]` : ""}`];
  for (const q of claim.quotes) {
    const p = passages.get(q.passage_id);
    const where = p ? `${p.locator.kind}: ${p.locator.value}` : q.passage_id;
    lines.push(quoteBlock(`"${q.text}"`), `  (${where}${p?.is_ocr ? ", machine OCR, may contain recognition errors" : ""})`);
  }
  if (claim.notes) lines.push(`  Note: ${claim.notes}`);
  return lines;
}

function gapLine(g: Gap): string {
  const where = [g.source_id, g.sub_question_id].filter(Boolean).join(", ");
  return `- ${g.kind.replace(/_/g, " ")}${where ? ` (${where})` : ""}: ${g.message}`;
}

function sourceLine(r: SourceRecord, n: number): string {
  const parts = [`**S${n}** ${r.title}`];
  if (r.creators.length > 0) parts.push(r.creators.join("; "));
  if (r.date_text) parts.push(r.date_text);
  parts.push(r.source_links.map((l) => `[${l.source_id}](${l.url})`).join(", "));
  if (r.doi) parts.push(`DOI ${r.doi}`);
  if (r.rights) parts.push(`rights: ${r.rights.field} = "${r.rights.value}"`);
  return `- ${parts.join(". ")}`;
}

export function renderReport(result: RunResult): string {
  const passages = new Map(result.passages.map((p) => [p.id, p]));
  const sources = citedRecords(result);
  const sourceNumber = new Map(sources.map((r, i) => [r.id, i + 1]));
  const out: string[] = [`# ${result.run.question}`, "", `Run ${result.run.id}, ${result.run.created_at}. ${result.claims.length} verified claim(s) from ${sources.length} source(s).`, ""];
  if (result.mode === "rules") {
    out.push("Read without an AI model. Each claim is one museum record field, quoted exactly and named. Archives and scholarship were not read, and there are no summaries.", "");
  }

  out.push("## Findings", "");
  for (const sq of result.plan.sub_questions) {
    out.push(`### ${sq.id}: ${sq.text}`, "");
    const summary = result.findings.filter((f) => f.sub_question_id === sq.id);
    for (const f of summary) out.push(`${f.text} (${f.claim_ids.join(", ")})`, "");
    const claims = result.claims.filter((c) => c.sub_question_ids?.includes(sq.id));
    if (claims.length === 0) out.push(result.mode === "rules" && !sq.route.some((s) => RULE_SOURCES.has(s)) ? "Not searched without an AI model. See Gaps." : "No verified claims. See Gaps.", "");
    for (const c of claims) out.push(...claimLines(c, sourceNumber, passages));
    if (claims.length > 0) out.push("");
  }

  out.push("## Conflicts", "");
  if (result.conflicts.length === 0) out.push("None found among verified claims. That is not evidence that sources agree.", "");
  for (const k of result.conflicts) out.push(`- **${k.id}** ${k.dimension}: ${k.description} (${k.claim_ids.join(", ")})`);
  if (result.conflicts.length > 0) out.push("");

  if (result.related.length > 0) {
    out.push("Possible impressions of the same design, kept as separate records:", "");
    for (const l of result.related) out.push(`- ${l.record_ids.join(" and ")}, matching on ${l.basis.join(" and ")}`);
    out.push("");
  }

  out.push("## Sources", "");
  if (sources.length === 0) out.push("No source supports a verified claim.", "");
  sources.forEach((r, i) => out.push(sourceLine(r, i + 1)));
  if (sources.length > 0) out.push("");

  out.push("## Gaps", "");
  if (result.gaps.length === 0) out.push("None recorded.", "");
  // Identical gaps (the same failure on several records) print once, with a count.
  const counts = new Map<string, number>();
  for (const g of result.gaps) counts.set(gapLine(g), (counts.get(gapLine(g)) ?? 0) + 1);
  for (const [line, n] of counts) out.push(n > 1 ? `${line} (${n} times)` : line);
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
