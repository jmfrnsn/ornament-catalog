// Rijksmuseum records are Linked Art JSON-LD. Flattening keeps every text
// statement at its own JSON path, so quotes stay exact substrings of the record.
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { log } from "../../log.js";
import { SourceRecord, type Passage, type Rights, type SubQuery } from "../../schemas.js";
import type { SourceAdapter } from "../types.js";
import { fieldPassages, yearOf, yearRange, type FieldValue, type MuseumOptions } from "./fields.js";

export const RIJKS_BASE = "https://data.rijksmuseum.nl";
const PROFILE = "la-framed";

const AAT = "http://vocab.getty.edu/aat/";
const AAT_SORT_VALUE = `${AAT}300456575`;
const AAT_WEB_PAGE = `${AAT}300264578`;
const AAT_OBJECT_NUMBER = `${AAT}300312355`;
const LANGUAGES: Record<string, string> = { [`${AAT}300388277`]: "en", [`${AAT}300388256`]: "nl" };

const SearchPage = z.object({ orderedItems: z.array(z.object({ id: z.string().url() })).default([]) });

type Json = Record<string, unknown>;

function asObject(v: unknown): Json | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
}

function ids(v: unknown): string[] {
  return asList(v).flatMap((x) => {
    const id = asObject(x)?.id;
    return typeof id === "string" ? [id] : [];
  });
}

function languageOf(node: Json): string | undefined {
  return ids(node.language).map((id) => LANGUAGES[id]).find(Boolean);
}

/** Search URLs to try in order. The API matches one word per field and ANDs fields. */
export function buildRijksSearchUrls(q: Pick<SubQuery, "keywords" | "maker">, baseUrl = RIJKS_BASE): string[] {
  const words = [...new Set(q.keywords.flatMap((k) => k.split(/\s+/)).filter((w) => w.length >= 3))].slice(0, 2);
  const make = (params: Record<string, string>) => {
    const url = new URL("/search/collection", baseUrl);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url.toString();
  };
  const urls: string[] = [];
  if (q.maker) {
    for (const w of words) urls.push(make({ creator: q.maker, title: w }));
    urls.push(make({ creator: q.maker }));
  }
  for (const w of words) urls.push(make({ title: w }));
  for (const w of words) urls.push(make({ description: w }));
  return urls.slice(0, 4);
}

export function rijksObjectUrl(numericId: string, baseUrl = RIJKS_BASE): string {
  const url = new URL(`/${numericId}`, baseUrl);
  url.searchParams.set("_profile", PROFILE);
  return url.toString();
}

/**
 * Every text statement in the record, keyed by JSON path. Skipped: sort-order
 * identifiers, vocabulary labels of classifications, record-authoring dates, and bare URLs.
 */
export function rijksFields(obj: Json): FieldValue[] {
  const fields: FieldValue[] = [];
  const walk = (node: unknown, path: string) => {
    if (Array.isArray(node)) {
      node.forEach((child, i) => walk(child, `${path}[${i}]`));
      return;
    }
    const o = asObject(node);
    if (!o) return;
    if (o.type === "Identifier" && ids(o.classified_as).includes(AAT_SORT_VALUE)) return;
    for (const [key, value] of Object.entries(o)) {
      const at = path ? `${path}.${key}` : key;
      if (key === "created_by" || (key === "classified_as" && path !== "")) continue;
      if ((key === "content" || key === "@value") && typeof value === "string") {
        if (value.trim() === "" || /^https?:\/\/\S+$/.test(value)) continue;
        const lang = key === "@value" ? (o["@language"] as string | undefined) : languageOf(o);
        fields.push({ path: at, text: value, ...(lang ? { context: `language: ${lang}` } : {}) });
      } else if (typeof value === "object") {
        walk(value, at);
      }
    }
  };
  walk(obj, "");
  return fields;
}

/** English first, then whatever the record has. */
function preferEnglish(nodes: Json[]): Json | undefined {
  return nodes.find((n) => languageOf(n) === "en") ?? nodes[0];
}

function contents(v: unknown): Json[] {
  return asList(v)
    .map(asObject)
    .filter((n): n is Json => n !== null && typeof n.content === "string" && n.content.trim() !== "");
}

function objectNumber(obj: Json): string | undefined {
  const node = contents(obj.identified_by).find((n) => n.type === "Identifier" && ids(n.classified_as).includes(AAT_OBJECT_NUMBER));
  return node?.content as string | undefined;
}

function webPage(obj: Json): string | undefined {
  for (const subject of asList(obj.subject_of).map(asObject)) {
    for (const carrier of asList(subject?.digitally_carried_by).map(asObject)) {
      if (carrier && ids(carrier.classified_as).includes(AAT_WEB_PAGE)) return ids(carrier.access_point)[0];
    }
  }
  return undefined;
}

/** The image's own rights statement, plus the metadata licence as a note. */
export function rijksImage(obj: Json): { rights: Rights | null; imageUrl: string | null } {
  const subjects = asList(obj.subject_of).map(asObject);
  const metadataLicence = subjects.flatMap((s) => asList(s?.subject_to).flatMap((r) => ids(asObject(r)?.classified_as)))[0];
  const note = metadataLicence ? `metadata licence: ${metadataLicence}` : null;
  for (const [i, subject] of subjects.entries()) {
    for (const [j, carrier] of asList(subject?.digitally_carried_by).map(asObject).entries()) {
      for (const [k, statement] of asList(carrier?.referred_to_by).map(asObject).entries()) {
        const url = statement?.content;
        if (typeof url !== "string") continue;
        const open = /creativecommons\.org\/(publicdomain\/mark|publicdomain\/zero)\//.test(url);
        const image = ids(carrier?.access_point)[0] ?? null;
        return {
          rights: {
            status: open ? (url.includes("/zero/") ? "cc0" : "public_domain") : "unknown",
            field: `subject_of[${i}].digitally_carried_by[${j}].referred_to_by[${k}].content`,
            value: url,
            note,
          },
          imageUrl: open ? image : null,
        };
      }
    }
  }
  return { rights: null, imageUrl: null };
}

function productionStatements(obj: Json): Json[] {
  const production = asObject(obj.produced_by);
  return contents(production?.referred_to_by);
}

function timespan(obj: Json): Json | null {
  return asObject(asObject(obj.produced_by)?.timespan);
}

export function rijksToSourceRecord(raw: unknown, requestUrl: string, retrievedAt: string): SourceRecord | null {
  const obj = asObject(raw);
  if (!obj || obj.type !== "HumanMadeObject" || typeof obj.id !== "string") return null;
  const numericId = obj.id.split("/").pop() ?? "";
  const names = contents(obj.identified_by).filter((n) => n.type === "Name");
  const title = (preferEnglish(names)?.content as string | undefined)?.trim();
  if (!title || !/^\d+$/.test(numericId)) return null;

  const number = objectNumber(obj);
  // The production statement reads "Hans Sebald Beham (mentioned on object)"; kept as written.
  const statements = productionStatements(obj);
  const english = statements.filter((n) => languageOf(n) === "en");
  const creators = (english.length ? english : statements.slice(0, 1)).map((n) => (n.content as string).trim());
  const span = timespan(obj);
  const year = (v: unknown) => (typeof v === "string" && /^\d{4}/.test(v) ? yearOf(v) : null);
  const dateText = preferEnglish(contents(span?.identified_by))?.content as string | undefined;
  const places = asList(asObject(obj.produced_by)?.part).flatMap((p) => asList(asObject(p)?.took_place_at));
  const placeText = places.flatMap((p) => asList(asObject(p)?.notation)).map(asObject).find((n) => typeof n?.["@value"] === "string")?.[
    "@value"
  ] as string | undefined;
  const pageUrl = webPage(obj) ?? obj.id;
  const { rights, imageUrl } = rijksImage(obj);

  const checked = SourceRecord.safeParse({
    id: `rijksmuseum:${number ?? numericId}`,
    source_id: "rijksmuseum",
    title,
    creators,
    date: yearRange(year(span?.begin_of_the_begin), year(span?.end_of_the_end)),
    date_text: dateText?.trim() || null,
    place_text: placeText?.trim() || null,
    url: pageUrl,
    doi: null,
    open_access_url: null,
    image_url: imageUrl,
    rights,
    source_links: [{ source_id: "rijksmuseum", external_id: numericId, url: obj.id }],
    raw_metadata: { object: obj, request_url: requestUrl, object_number: number ?? null },
    retrieved_at: retrievedAt,
  });
  if (!checked.success) {
    log.warn("dropping Rijksmuseum object that failed validation", { id: numericId, issues: checked.error.issues.length });
    return null;
  }
  return checked.data;
}

export class RijksmuseumAdapter implements SourceAdapter {
  readonly id = "rijksmuseum";
  readonly holds = "objects" as const;
  readonly kind = "archival" as const;
  private readonly now: () => Date;

  constructor(private readonly opts: MuseumOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  /** Tries the narrowest search first and stops at the first that returns objects. */
  async search(q: SubQuery): Promise<SourceRecord[]> {
    for (const url of buildRijksSearchUrls(q, this.opts.baseUrl)) {
      const page = SearchPage.parse(await this.opts.http.getJson(url));
      if (page.orderedItems.length === 0) continue;
      const records: SourceRecord[] = [];
      for (const item of page.orderedItems.slice(0, this.opts.perPage ?? 10)) {
        const rec = await this.lookup(item.id.split("/").pop() ?? "");
        if (rec) records.push(rec);
      }
      return records;
    }
    return [];
  }

  /** By the numeric id in the object's URI (https://id.rijksmuseum.nl/200485262). */
  async lookup(numericId: string): Promise<SourceRecord | null> {
    if (!/^\d+$/.test(numericId)) return null;
    const url = rijksObjectUrl(numericId, this.opts.baseUrl);
    try {
      return rijksToSourceRecord(await this.opts.http.getJson(url), url, this.now().toISOString());
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  fetchPassages(rec: SourceRecord, terms: string[]): Promise<Passage[]> {
    const { object, request_url } = rec.raw_metadata as { object?: Json; request_url?: string };
    if (!object) return Promise.resolve([]);
    return Promise.resolve(fieldPassages(rec, rijksFields(object), terms, request_url ?? rec.url));
  }
}

