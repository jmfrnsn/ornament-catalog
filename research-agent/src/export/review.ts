// The catalog review export: proposals for a person to accept or reject.
// Nothing here is written to the catalog. Every proposed value is a quote
// from a verified claim, or is marked as derived and says how.
import type { Catalog } from "../catalog/catalog.js";
import { museumRef } from "../catalog/catalog.js";
import type { Claim, SourceRecord } from "../schemas.js";
import type { RunResult } from "../pipeline/run.js";

/**
 * The catalog's own era rule, copied from `scripts/source-met-ornaments.ts`
 * (mapEra) so this package stays standalone. Keep the two in step.
 */
export function catalogEra(begin?: number, dateText?: string): string {
  const text = (dateText ?? "").toLowerCase();
  const year = begin ?? 0;
  if (!year && /undated|n\.?d\.?/i.test(text)) return "Undated & Other";
  if (year > 0 && year < 1600) return "Renaissance & Earlier (pre-1600)";
  if (year >= 1600 && year < 1700) return "Baroque (17th c.)";
  if (year >= 1700 && year < 1800) return "Rococo & Neoclassical (18th c.)";
  if (year >= 1800 && year < 1900) return "19th-Century Revival & Historicism";
  if (year >= 1900) return "Modern (20th c.+)";
  if (/16th|renaissance|medieval|gothic/i.test(text)) return "Renaissance & Earlier (pre-1600)";
  if (/17th|baroque/i.test(text)) return "Baroque (17th c.)";
  if (/18th|rococo|neoclass/i.test(text)) return "Rococo & Neoclassical (18th c.)";
  if (/19th/i.test(text)) return "19th-Century Revival & Historicism";
  if (/20th|21st/i.test(text)) return "Modern (20th c.+)";
  return "Undated & Other";
}

/** ISO 3166 numeric codes, matching `lib/ornaments/geography.ts`, plus places sources in this run name. */
const COUNTRIES: Array<{ code: string; name: string; aliases: string[]; onCatalogMap: boolean }> = [
  { code: "250", name: "France", aliases: ["france", "paris", "lyon"], onCatalogMap: true },
  { code: "276", name: "Germany", aliases: ["germany", "duitsland", "nuremberg", "nürnberg", "augsburg"], onCatalogMap: true },
  { code: "380", name: "Italy", aliases: ["italy", "italië", "rome", "venice", "florence", "milan"], onCatalogMap: true },
  { code: "826", name: "United Kingdom", aliases: ["united kingdom", "england", "great britain", "london", "scotland"], onCatalogMap: true },
  { code: "203", name: "Czechia", aliases: ["czechia", "czech republic", "prague"], onCatalogMap: true },
  { code: "156", name: "China", aliases: ["china"], onCatalogMap: true },
  { code: "392", name: "Japan", aliases: ["japan", "edo", "tokyo"], onCatalogMap: true },
  { code: "840", name: "United States", aliases: ["united states", "usa", "new york"], onCatalogMap: true },
  { code: "056", name: "Belgium", aliases: ["belgium", "antwerp", "antwerpen", "brussels"], onCatalogMap: false },
  { code: "528", name: "Netherlands", aliases: ["netherlands", "nederland", "amsterdam", "haarlem", "leiden"], onCatalogMap: false },
];

/** A country only from a place a source states. Nationality words are never mapped here. */
export function countryFor(place: string): (typeof COUNTRIES)[number] | undefined {
  const words = place.toLowerCase().split(/[,;()]+/).map((w) => w.trim()).filter(Boolean);
  return COUNTRIES.find((c) => words.some((w) => c.aliases.includes(w)));
}

const INSTITUTION: Record<string, string> = {
  met: "The Met",
  artic: "Art Institute of Chicago",
  cleveland: "Cleveland Museum of Art",
  vam: "Victoria and Albert Museum",
  rijksmuseum: "Rijksmuseum",
};

function firstYear(r: SourceRecord): number | undefined {
  const d = r.date;
  if (!d) return undefined;
  return Number((typeof d === "string" ? d : d.start).slice(0, 4));
}

function quoteCitation(c: Claim, result: RunResult) {
  const passages = new Map(result.passages.map((p) => [p.id, p]));
  return c.quotes.map((q) => ({ claim_id: c.id, passage_id: q.passage_id, quote: q.text, url: passages.get(q.passage_id)?.retrieved_from ?? null }));
}

export interface ReviewExport {
  schema: "ornament-catalog-review/1";
  applied: false;
  run_id: string;
  catalog_source_id: string;
  generated_at: string;
  notes: { proposed_text: string; citations: ReturnType<typeof quoteCitation> } | null;
  origins: Array<Record<string, unknown>>;
  candidate_sources: Array<Record<string, unknown>>;
}

export function buildReviewExport(result: RunResult, catalog: Catalog, now: () => Date = () => new Date()): ReviewExport {
  const sourceId = result.plan.catalog_source_id;
  if (!sourceId) throw new Error("A review export needs a run planned from a catalog source (--source)");
  const entry = catalog.source(sourceId);
  if (!entry) throw new Error(`No catalog source with id ${sourceId}`);
  const records = new Map(result.groups.map((g) => [g.record.id, g.record]));
  const seed = result.plan.seed;
  const seedRecord = seed ? result.groups.find((g) => g.record.source_id === seed.source_id && g.record.source_links.some((l) => l.external_id === seed.external_id))?.record : undefined;
  const supported = result.claims.filter((c) => c.confidence === "supported");

  // Notes: only verbatim quotes from the catalog object's own record, each with its source.
  const ownClaims = supported.filter((c) => seedRecord && c.record_id === seedRecord.id && (c.subject ?? "record").toLowerCase() === "record");
  const noteLines = ownClaims.flatMap((c) => c.quotes.map((q) => `"${q.text}" (${INSTITUTION[seedRecord!.source_id] ?? seedRecord!.source_id})`));
  const notes = noteLines.length > 0 ? { proposed_text: [...new Set(noteLines)].join("\n"), citations: ownClaims.flatMap((c) => quoteCitation(c, result)) } : null;

  // Origins: only where a verified claim on the object's own record states a place.
  const origins = ownClaims
    .filter((c) => (c.type === "place_made" || c.type === "place_published") && c.value)
    .map((c) => {
      const country = countryFor(c.value!);
      const made = c.type === "place_made";
      const quote = c.quotes[0]!.text;
      return {
        id: sourceId,
        countryCode: country?.code ?? null,
        country: country?.name ?? null,
        label: country ? `${country.name} (stated place of ${made ? "production" : "publication"})` : null,
        basis: made ? "place of production stated by source" : "place of publication stated by source",
        note: `${INSTITUTION[seedRecord!.source_id] ?? seedRecord!.source_id} states "${quote}".${country && !country.onCatalogMap ? ` The catalog map has no region for ${country.name} yet.` : ""}${country ? "" : " No country could be matched; needs review."}`,
        evidenceUrl: seedRecord!.url,
        claim_id: c.id,
      };
    });

  // Candidate sources: other museum objects with verified claims, not already in the catalog.
  const inCatalog = new Set(catalog.sources.map((s) => s.url));
  const inCatalogRefs = new Set(catalog.sources.map((s) => museumRef(s.url)).filter((r) => r !== null).map((r) => `${r.adapterId}:${r.externalId}`));
  const relatedToSeed = new Set(result.related.filter((l) => seedRecord && l.record_ids.includes(seedRecord.id)).flatMap((l) => l.record_ids));
  const candidateIds = [...new Set(supported.map((c) => c.record_id).filter((id): id is string => !!id))].filter((id) => {
    const r = records.get(id);
    if (!r || !INSTITUTION[r.source_id] || r.id === seedRecord?.id) return false;
    const refs = r.source_links.map((l) => `${l.source_id}:${l.external_id}`);
    return !inCatalog.has(r.url) && !refs.some((x) => inCatalogRefs.has(x));
  });
  const candidate_sources = candidateIds.map((id) => {
    const r = records.get(id)!;
    const claims = supported.filter((c) => c.record_id === id);
    const statedPlace = claims.find((c) => c.type === "place_made" && c.value)?.value ?? null;
    const openImage = r.image_url && (r.rights?.status === "public_domain" || r.rights?.status === "cc0") ? r.image_url : null;
    return {
      title: r.title,
      creator: r.creators.length > 0 ? r.creators.join("; ") : null,
      year: r.date_text,
      type: INSTITUTION[r.source_id],
      era: catalogEra(firstYear(r), r.date_text ?? undefined),
      era_derived: `from the stated date "${r.date_text ?? "none"}" with the catalog's era rule`,
      region: statedPlace,
      url: r.url,
      imageUrl: openImage,
      status: "to_read",
      notes: null,
      relation: relatedToSeed.has(id) ? "possible impression of the same design" : "found by search",
      evidence: { record_id: id, claim_ids: claims.map((c) => c.id) },
    };
  });

  return { schema: "ornament-catalog-review/1", applied: false, run_id: result.run.id, catalog_source_id: sourceId, generated_at: now().toISOString(), notes, origins, candidate_sources };
}
