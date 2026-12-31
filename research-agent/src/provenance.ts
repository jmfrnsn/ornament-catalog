import type { Claim, Passage } from "./schemas.js";

export interface ProvenanceViolation {
  claim_id: string;
  passage_id: string;
  reason: "passage_not_found" | "passage_not_cited" | "quote_not_verbatim";
  quote: string;
}

/**
 * The hard rule: every quote is an exact, case-sensitive substring of the
 * stored passage it names, and that passage is one the claim cites.
 * No whitespace folding, no OCR cleanup, no fuzzy matching.
 */
export function findProvenanceViolations(claims: Claim[], passages: Passage[]): ProvenanceViolation[] {
  const byId = new Map(passages.map((p) => [p.id, p]));
  const violations: ProvenanceViolation[] = [];
  for (const claim of claims) {
    for (const quote of claim.quotes) {
      const base = { claim_id: claim.id, passage_id: quote.passage_id, quote: quote.text };
      const passage = byId.get(quote.passage_id);
      if (!passage) violations.push({ ...base, reason: "passage_not_found" });
      else if (!claim.passage_ids.includes(passage.id)) violations.push({ ...base, reason: "passage_not_cited" });
      else if (!passage.text.includes(quote.text)) violations.push({ ...base, reason: "quote_not_verbatim" });
    }
    for (const id of claim.passage_ids) {
      if (!byId.has(id)) violations.push({ claim_id: claim.id, passage_id: id, reason: "passage_not_found", quote: "" });
    }
  }
  return violations;
}

export function assertProvenance(claims: Claim[], passages: Passage[]): void {
  const violations = findProvenanceViolations(claims, passages);
  if (violations.length > 0) {
    const summary = violations.map((v) => `${v.claim_id}/${v.passage_id}: ${v.reason}`).join(", ");
    throw new Error(`Provenance check failed: ${summary}`);
  }
}
