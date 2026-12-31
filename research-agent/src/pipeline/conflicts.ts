// Conflicts: claims of the same type about the same subject, from different
// records, whose quoted values differ. Each becomes a Conflict that lists
// every side verbatim. Nothing is reconciled, ranked, or averaged.
import { randomUUID } from "node:crypto";
import { sameMaker } from "../related.js";
import type { Claim, ClaimType, Conflict, ConflictDimension, RelatedLink, SourceRecord } from "../schemas.js";
import { normalizeTitle } from "./dedupe.js";

const DIMENSION: Partial<Record<ClaimType, ConflictDimension>> = {
  date: "date",
  maker: "attribution",
  design_source: "basis",
  place_made: "place",
  place_published: "place",
  number: "number",
};

/**
 * A date's comparable shape. Approximation words ("ca.", "about") are ignored;
 * open ends ("after", "before") are kept, because they say something different.
 */
export function dateKey(value: string): string {
  const years = [...value.matchAll(/\b(1\d{3}|20\d{2})(?:\s*[–/-]\s*(\d{1,4})\b)?/g)].flatMap((m) => {
    const first = Number(m[1]);
    if (!m[2]) return [first];
    return [first, m[2].length === 4 ? Number(m[2]) : Number(String(first).slice(0, 4 - m[2].length) + m[2])];
  });
  const centuries = [...value.matchAll(/(\d{1,2})(?:st|nd|rd|th)\b/gi)].map((m) => Number(m[1]));
  let start: number | undefined;
  let end: number | undefined;
  if (years.length > 0) [start, end] = [Math.min(...years), Math.max(...years)];
  else if (centuries.length > 0) [start, end] = [(Math.min(...centuries) - 1) * 100, Math.max(...centuries) * 100 - 1];
  if (start === undefined) return `text:${normalizeTitle(value)}`;
  const from = /\bbefore\b/i.test(value) ? "open" : String(start);
  const to = /\bafter\b/i.test(value) ? "open" : String(end);
  return `${from}..${to}`;
}

const stripAfter = (v: string) => v.replace(/^(after( (a )?design by)?|naar ontwerp van|d'après|nach)\s+/i, "").trim();

function sameValue(type: ClaimType, a: string, b: string): boolean {
  switch (type) {
    case "date":
      return dateKey(a) === dateKey(b);
    case "maker":
    case "design_source":
      return normalizeTitle(stripAfter(a)) === normalizeTitle(stripAfter(b)) || sameMaker(stripAfter(a), stripAfter(b));
    case "number":
      return Number(a.replace(/[^\d.]/g, "")) === Number(b.replace(/[^\d.]/g, ""));
    default:
      return normalizeTitle(a) === normalizeTitle(b);
  }
}

/** Records linked as related impressions count as one subject. */
function clusters(links: RelatedLink[]): (id: string) => string {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    const p = parent.get(id) ?? id;
    if (p === id) return id;
    const root = find(p);
    parent.set(id, root);
    return root;
  };
  for (const l of links) parent.set(find(l.record_ids[0]), find(l.record_ids[1]));
  return find;
}

export function detectConflicts(claims: Claim[], records: ReadonlyMap<string, SourceRecord>, links: RelatedLink[] = [], runId: string = randomUUID()): Conflict[] {
  const cluster = clusters(links);
  const subjectKey = (c: Claim) => (!c.subject || c.subject.toLowerCase() === "record" ? `object:${cluster(c.record_id ?? c.id)}` : `name:${normalizeTitle(c.subject)}`);

  const buckets = new Map<string, Claim[]>();
  for (const c of claims) {
    if (!c.type || !DIMENSION[c.type] || !c.value || !c.record_id) continue;
    const key = `${c.type}|${subjectKey(c)}`;
    buckets.set(key, [...(buckets.get(key) ?? []), c]);
  }

  const conflicts: Conflict[] = [];
  for (const group of buckets.values()) {
    const type = group[0]!.type!;
    const sides: Claim[][] = [];
    for (const c of group) {
      const side = sides.find((s) => sameValue(type, s[0]!.value!, c.value!));
      if (side) side.push(c);
      else sides.push([c]);
    }
    if (sides.length < 2) continue;
    if (new Set(group.map((c) => c.record_id)).size < 2) continue;
    const describe = (s: Claim[]) =>
      `"${s[0]!.value}" (${[...new Set(s.map((c) => {
        const r = records.get(c.record_id!);
        return r ? `${r.source_id}, "${r.title}"` : c.record_id!;
      }))].join("; ")})`;
    conflicts.push({
      id: `k${conflicts.length + 1}`,
      run_id: runId,
      claim_ids: group.map((c) => c.id),
      dimension: DIMENSION[type]!,
      description: `Sources disagree on ${type.replace("_", " ")}: ${sides.map(describe).join(" vs ")}.`,
    });
  }
  return conflicts;
}
