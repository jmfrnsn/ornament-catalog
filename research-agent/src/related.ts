// Candidate links between records at different institutions that may be
// impressions of one design. Records are never merged: each keeps its own
// dates, places and attributions, so the disagreements stay visible.
import { RelatedLink, type Passage, type RelatedBasis, type SourceRecord } from "./schemas.js";

type Evidence = RelatedLink["evidence"][number];

// Catalogues raisonnés that number ornament prints. Two records citing the same
// number are strong evidence of one design, whatever their titles say.
const CATALOGUES = ["Schéle", "Bartsch", "Berliner", "Guilmard", "Pauli", "Jessen"];
const AUTHOR = `(${CATALOGUES.map((c) => c.replace("é", "[eé]")).join("|")})`;
// "Schéle, Sune. Cornelis Bos: ... 1965, no. 152." and "Schéle 2".
const CITED_NO = new RegExp(`${AUTHOR}\\b[^\\n]{0,200}?\\bno\\.\\s*(\\d+)`, "giu");
const CITED_BARE = new RegExp(`${AUTHOR}\\s+(\\d+)\\b`, "giu");

// Generic words that say nothing about which design a print shows.
const STOP = new Set(
  "ornament ornamental ornaments design designs print prints panel panels plate plates from with after the and for "
    .concat("een met van tussen het der des les une avec dans series serie suite engraving etching untitled")
    .split(/\s+/),
);

const ANONYMOUS = /\b(anonymous|anoniem|unknown|onbekend)\b/i;

function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Name tokens with parentheticals, role labels and punctuation removed. Order does not matter. */
export function nameTokens(name: string): Set<string> {
  const plain = fold(name)
    .replace(/\([^)]*\)/g, " ")
    .replace(/^[^:]*:\s*/, "");
  return new Set(plain.split(/[^\p{L}]+/u).filter((t) => t.length > 1));
}

/** Same person when every token of the shorter name appears in the longer one, with at least two tokens. */
export function sameMaker(a: string, b: string): boolean {
  if (ANONYMOUS.test(a) || ANONYMOUS.test(b)) return false;
  const [short, long] = [nameTokens(a), nameTokens(b)].sort((x, y) => x.size - y.size) as [Set<string>, Set<string>];
  return short.size >= 2 && [...short].every((t) => long.has(t));
}

function titleWords(title: string): string[] {
  return fold(title)
    .split(/[^\p{L}]+/u)
    .filter((w) => w.length >= 5 && !STOP.has(w));
}

function commonPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i;
}

/** A shared distinctive word, allowing for language endings ("palmet" and "palmette"). */
export function titlesShareWord(a: string, b: string): boolean {
  const bw = titleWords(b);
  return titleWords(a).some((x) => bw.some((y) => commonPrefix(x, y) >= Math.min(6, x.length, y.length)));
}

export interface CatalogueCitation {
  key: string;
  passage_id: string;
  text: string;
}

/** Catalogue numbers cited in a record's passages, each with its exact quoted text. */
export function catalogueCitations(passages: Passage[]): CatalogueCitation[] {
  const found: CatalogueCitation[] = [];
  for (const p of passages) {
    for (const re of [CITED_NO, CITED_BARE]) {
      for (const m of p.text.matchAll(re)) {
        found.push({ key: `${fold(m[1]!)}:${m[2]}`, passage_id: p.id, text: m[0] });
      }
    }
  }
  return found;
}

function institution(rec: SourceRecord): string {
  return rec.source_id;
}

function compare(a: SourceRecord, b: SourceRecord, pa: Passage[], pb: Passage[]): { basis: RelatedBasis[]; evidence: Evidence[] } {
  const basis: RelatedBasis[] = [];
  const evidence: Evidence[] = [];

  const citedB = catalogueCitations(pb);
  for (const ca of catalogueCitations(pa)) {
    const cb = citedB.find((c) => c.key === ca.key);
    if (cb) {
      basis.push("catalogue_number");
      evidence.push(
        { record_id: a.id, basis: "catalogue_number", field: ca.passage_id, text: ca.text },
        { record_id: b.id, basis: "catalogue_number", field: cb.passage_id, text: cb.text },
      );
      break;
    }
  }

  const makers = a.creators.flatMap((x, i) => b.creators.flatMap((y, j) => (sameMaker(x, y) ? [[i, j] as const] : [])))[0];
  if (makers) {
    const [i, j] = makers;
    basis.push("maker");
    evidence.push(
      { record_id: a.id, basis: "maker", field: `creators[${i}]`, text: a.creators[i]! },
      { record_id: b.id, basis: "maker", field: `creators[${j}]`, text: b.creators[j]! },
    );
  }

  if (titlesShareWord(a.title, b.title)) {
    basis.push("title");
    evidence.push({ record_id: a.id, basis: "title", field: "title", text: a.title }, { record_id: b.id, basis: "title", field: "title", text: b.title });
  }
  return { basis, evidence };
}

/**
 * Links records from different institutions that share a catalogue number, or
 * share both a maker and a distinctive title word. A maker alone is not enough:
 * one printmaker can account for hundreds of objects.
 */
export function relateImpressions(records: SourceRecord[], passagesByRecord: ReadonlyMap<string, Passage[]> = new Map()): RelatedLink[] {
  const links: RelatedLink[] = [];
  for (let x = 0; x < records.length; x++) {
    for (let y = x + 1; y < records.length; y++) {
      const [a, b] = [records[x]!, records[y]!].sort((r, s) => r.id.localeCompare(s.id)) as [SourceRecord, SourceRecord];
      if (institution(a) === institution(b)) continue;
      const { basis, evidence } = compare(a, b, passagesByRecord.get(a.id) ?? [], passagesByRecord.get(b.id) ?? []);
      const linked = basis.includes("catalogue_number") || (basis.includes("maker") && basis.includes("title"));
      if (!linked) continue;
      links.push(RelatedLink.parse({ id: `rel:${a.id}|${b.id}`, kind: "related_impression", record_ids: [a.id, b.id], basis, evidence }));
    }
  }
  return links;
}
