// No-key mode: claims read from museum record fields by fixed rules, with no
// AI model. Each claim quotes one field verbatim and says which field it is.
// Only fields whose meaning is clear become dates, makers, design sources or
// places; anything less certain is reported as what the field says, typed
// "other", so it never feeds a place of production.
import type { Gap, Passage, Plan, SubQuery } from "../schemas.js";
import type { DraftClaim, GroupPassages } from "./extract.js";
import type { ClaimType } from "../schemas.js";

/** Display names, shared with the catalog review export. */
export const INSTITUTION: Record<string, string> = {
  met: "The Met",
  artic: "Art Institute of Chicago",
  cleveland: "Cleveland Museum of Art",
  vam: "Victoria and Albert Museum",
  rijksmuseum: "Rijksmuseum",
};

/** Sources whose records the rules can read. */
export const RULE_SOURCES = new Set(Object.keys(INSTITUTION));

interface FieldClaim {
  type: ClaimType;
  /** What the field is, in words, e.g. "date" or "place of origin". */
  label: string;
  /** The exact text to quote: the whole field, or its first line. */
  quote: string;
  value: string;
}

type Reader = (path: string, context: string, text: string, all: Passage[]) => FieldClaim | null;

const firstLine = (t: string) => t.split(/\r?\n|\r/)[0]!.trim();
const field = (type: ClaimType, label: string, text: string): FieldClaim | null => {
  const quote = firstLine(text);
  return quote ? { type, label, quote, value: quote } : null;
};

/** A maker field's role, from the text ("After Cornelis Massys") or its context ("role: Publisher"). */
function makerRole(text: string, context: string): { type: ClaimType; label: string } {
  const both = `${context} ${text}`.toLowerCase();
  if (/\b(copy after|after design by|after)\b/.test(both)) return { type: "design_source", label: "design source" };
  if (/\bpublish/.test(both)) return { type: "other", label: "publisher" };
  return { type: "maker", label: "maker" };
}

const pathOf = (p: Passage) => p.locator.value.split(" (")[0]!;

const READERS: Record<string, Reader> = {
  met(path, context, text, all) {
    if (path === "objectDate") return field("date", "date", text);
    if (/^constituents\[\d+\]\.name$/.test(path)) {
      const r = makerRole(text, context);
      return field(r.type, r.label, text);
    }
    // artistDisplayName repeats the first constituent; use it only when there are none.
    if (path === "artistDisplayName" && !all.some((p) => pathOf(p).startsWith("constituents["))) return field(makerRole(text, "").type, "maker", text);
    // The Met defines country as where a work was "created or found", so it is not a place of production.
    if (["city", "country", "region"].includes(path)) return field("other", path, text);
    return null;
  },
  vam(path, context, text) {
    if (/^productionDates\[\d+\]\.date\.text$/.test(path)) return field("date", "date", text);
    if (/^placesOfOrigin\[\d+\]\.place\.text$/.test(path)) {
      return /association:\s*published/i.test(context) ? field("place_published", "place of publication", text) : field("place_made", "place of production", text);
    }
    if (/^artistMakerPerson\[\d+\]\.name\.text$/.test(path)) {
      const r = makerRole(text, context.replace(/association:\s*/i, ""));
      return field(r.type, r.label, text);
    }
    return null;
  },
  artic(path, _context, text) {
    if (path === "date_display") return field("date", "date", text);
    if (path === "artist_display") return field("maker", "maker", text);
    // Chicago's place of origin often follows the artist's nationality, so it is not treated as a place of production.
    if (path === "place_of_origin") return field("other", "place of origin", text);
    return null;
  },
  cleveland(path, context, text) {
    if (path === "creation_date") return field("date", "date", text);
    if (/^creators\[\d+\]\.description$/.test(path)) {
      const r = makerRole(text, context);
      return field(r.type, r.label, text);
    }
    return null;
  },
  rijksmuseum(path, context, text, all) {
    const english = /language:\s*en/.test(context);
    const hasEnglish = (re: RegExp) => all.some((p) => re.test(pathOf(p)) && /language:\s*en/.test(p.locator.value));
    if (/^produced_by\.timespan\.identified_by\[\d+\]\.content$/.test(path)) {
      return english || !hasEnglish(/^produced_by\.timespan\.identified_by/) ? field("date", "date", text) : null;
    }
    // "printmaker: Hans Sebald Beham (mentioned on object), Germany (possibly)" or "after design by Hans Sebald Beham ..."
    const part = /^produced_by\.part\[\d+\]\.referred_to_by\[\d+\]\.content$/.test(path) && english;
    const m = part ? (text.match(/^([^:,]+):\s*([^,]+)/) ?? text.match(/^(after design by)\s+([^,]+)/i)) : null;
    if (m) {
      const r = makerRole(m[2]!, m[1]!);
      return { type: r.type, label: r.type === "other" ? m[1]!.trim() : r.label, quote: firstLine(text), value: m[2]!.trim() };
    }
    return null;
  },
};

function statement(source: string, f: FieldClaim, context: string): string {
  const where = context && !/^language:/.test(context) ? ` (${context})` : "";
  return `${INSTITUTION[source] ?? source} gives the ${f.label} as "${f.value}"${where}.`;
}

/** Claims from one museum record's fields. Records from other sources yield none. */
export function extractByRules(item: GroupPassages): DraftClaim[] {
  const rec = item.group.record;
  const read = READERS[rec.source_id];
  if (!read) return [];
  const sqIds = item.group.sub_question_ids.length > 0 ? item.group.sub_question_ids : item.subQuestions.slice(0, 1).map((sq) => sq.id);
  const seen = new Set<string>();
  const drafts: DraftClaim[] = [];
  for (const p of item.passages) {
    const [path = "", ...rest] = p.locator.value.split(" (");
    const context = rest.join(" (").replace(/\)$/, "");
    const f = read(path, context, p.text, item.passages);
    const key = f ? `${f.type}|${f.label}|${f.value.toLowerCase()}` : "";
    if (!f || seen.has(key) || !p.text.includes(f.quote)) continue;
    seen.add(key);
    drafts.push({
      record_id: rec.id,
      statement: statement(rec.source_id, f, context),
      type: f.type,
      subject: "record",
      value: f.value,
      passage_ids: [p.id],
      quotes: [{ passage_id: p.id, text: f.quote }],
      sub_question_ids: sqIds,
    });
  }
  return drafts;
}

/** The plan cut down to sources the rules can read, with a gap for each source left out. */
export function rulesPlan(plan: Plan): { plan: Plan; gaps: Gap[] } {
  const gaps: Gap[] = [];
  const subs: SubQuery[] = [];
  for (const sq of plan.sub_questions) {
    const kept = sq.route.filter((s) => RULE_SOURCES.has(s));
    const left = sq.route.filter((s) => !RULE_SOURCES.has(s));
    if (left.length > 0) gaps.push({ kind: "needs_model", message: `Not searched without an AI model: ${left.join(", ")} (free text needs a model to read)`, sub_question_id: sq.id });
    if (kept.length > 0) subs.push({ ...sq, route: kept });
  }
  return { plan: { ...plan, sub_questions: subs }, gaps };
}

const STOPWORDS = new Set(["a", "an", "the", "and", "or", "of", "with", "in", "on", "under", "from", "for", "to", "by", "at", "de", "la", "le", "et"]);

/** Content words, folded for comparison. */
export function titleWords(text: string): Set<string> {
  const words = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return new Set(words.filter((w) => w.length > 1 && !STOPWORDS.has(w)));
}

function sharedCount(want: Set<string>, have: Set<string>): number {
  return [...want].filter((w) => have.has(w)).length;
}

/**
 * Without a model nothing filters loose keyword hits, so a search result is
 * read only when its title shares at least two content words with the search
 * that found it, or with the catalog entry's own title (all of them, if that
 * title is a single word).
 */
export function titleMatchesSearch(title: string, subQueries: SubQuery[], seedTitle?: string): boolean {
  const have = titleWords(title);
  if (seedTitle) {
    const seed = titleWords(seedTitle);
    if (seed.size > 0 && sharedCount(seed, have) >= Math.min(2, seed.size)) return true;
  }
  return subQueries.some((sq) => sharedCount(titleWords(sq.keywords.join(" ")), have) >= 2);
}
