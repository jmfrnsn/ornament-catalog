// Dedupe: publications merge on DOI first, then normalized title plus year.
// Museum objects and newspaper pages merge only with themselves: two
// impressions of one print are two objects, and their differences are evidence.
import type { AdapterRegistry } from "../adapters/registry.js";
import type { SourceRecord, SourceLink } from "../schemas.js";
import type { Retrieved } from "./retrieve.js";

export interface RecordGroup {
  /** The first member's fields, with every member's source links. */
  record: SourceRecord;
  /** Every record merged here, kept whole so each adapter can fetch its own passages. */
  members: SourceRecord[];
  sub_question_ids: string[];
}

/** Lowercase, no diacritics or punctuation, single spaces. */
export function normalizeTitle(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function recordYear(record: SourceRecord): string | null {
  const d = record.date;
  if (!d) return null;
  return (typeof d === "string" ? d : d.start).slice(0, 4);
}

function holdsObjects(record: SourceRecord, registry: AdapterRegistry): boolean {
  return registry.get(record.source_id)?.holds === "objects";
}

/** Keys that make two records the same work. Order matters only for readability. */
function matchKeys(record: SourceRecord, registry: AdapterRegistry): string[] {
  const own = `id:${record.source_id}:${record.id}`;
  if (holdsObjects(record, registry)) return [own];
  const keys = [own];
  if (record.doi) keys.push(`doi:${record.doi}`);
  const year = recordYear(record);
  const title = normalizeTitle(record.title);
  // Without a year, a shared title is too weak to merge on.
  if (year && title) keys.push(`title:${title}|${year}`);
  return keys;
}

function mergeLinks(members: SourceRecord[]): SourceLink[] {
  const seen = new Map<string, SourceLink>();
  for (const link of members.flatMap((m) => m.source_links)) {
    seen.set(`${link.source_id}|${link.external_id}|${link.url}`, link);
  }
  return [...seen.values()];
}

export function dedupe(retrieved: Retrieved[], registry: AdapterRegistry): RecordGroup[] {
  // Union-find over records, joined whenever they share a key.
  const parent = retrieved.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const owner = new Map<string, number>();
  retrieved.forEach((r, i) => {
    for (const key of matchKeys(r.record, registry)) {
      const j = owner.get(key);
      if (j === undefined) owner.set(key, i);
      else parent[find(i)] = find(j);
    }
  });

  const groups = new Map<number, Retrieved[]>();
  retrieved.forEach((r, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), r]);
  });

  return [...groups.values()].map((items) => {
    const members: SourceRecord[] = [];
    for (const item of items) {
      if (!members.some((m) => m.source_id === item.record.source_id && m.id === item.record.id)) members.push(item.record);
    }
    const first = members[0]!;
    const record: SourceRecord = {
      ...first,
      doi: first.doi ?? members.find((m) => m.doi)?.doi ?? null,
      open_access_url: first.open_access_url ?? members.find((m) => m.open_access_url)?.open_access_url ?? null,
      source_links: mergeLinks(members),
    };
    return { record, members, sub_question_ids: [...new Set(items.flatMap((i) => i.sub_question_ids))] };
  });
}
