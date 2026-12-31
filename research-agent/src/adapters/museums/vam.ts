import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { log } from "../../log.js";
import { SourceRecord, type Passage, type RecordDate, type Rights, type SubQuery } from "../../schemas.js";
import type { SourceAdapter } from "../types.js";
import { fieldPassages, getPath, textField, yearOf, yearRange, type FieldValue, type MuseumOptions } from "./fields.js";

export const VAM_BASE = "https://api.vam.ac.uk";

const Text = z.object({ text: z.string().nullish() }).passthrough();

// Lenient: the V&A returns "" and [] for empty values.
export const VamObject = z
  .object({
    systemNumber: z.string().min(1),
    accessionNumber: z.string().nullish(),
    objectType: z.string().nullish(),
    titles: z.array(z.object({ title: z.string().nullish() }).passthrough()).nullish(),
    artistMakerPerson: z.array(z.object({ name: Text.nullish(), association: Text.nullish() }).passthrough()).nullish(),
    placesOfOrigin: z.array(z.object({ place: Text.nullish(), association: Text.nullish() }).passthrough()).nullish(),
    productionDates: z
      .array(
        z
          .object({
            date: z.object({ text: z.string().nullish(), earliest: z.string().nullish(), latest: z.string().nullish() }).nullish(),
            association: Text.nullish(),
          })
          .passthrough(),
      )
      .nullish(),
  })
  .passthrough();
export type VamObject = z.infer<typeof VamObject>;

const Meta = z
  .object({
    _links: z.object({ collection_page: z.object({ href: z.string() }).nullish() }).passthrough().nullish(),
    images: z
      .object({ _images_meta: z.array(z.object({ copyright: z.string().nullish() }).passthrough()).nullish() })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const ObjectResponse = z.object({ meta: Meta, record: z.unknown() });
const SearchResponse = z.object({ records: z.array(z.object({ systemNumber: z.string().min(1) }).passthrough()) });

// Short fields, quoted whole. The history fields are long and cut around the terms.
const FIELDS = [
  "objectType",
  "briefDescription",
  "physicalDescription",
  "materialsAndTechniques",
  "accessionNumber",
  "creditLine",
  "summaryDescription",
  "objectHistory",
  "historicalContext",
  "production",
];

export function buildVamSearchUrl(q: Pick<SubQuery, "keywords" | "date_range">, opts: Pick<MuseumOptions, "perPage" | "baseUrl"> = {}): string {
  const url = new URL("/v2/objects/search", opts.baseUrl ?? VAM_BASE);
  url.searchParams.set("q", q.keywords.join(" "));
  if (q.date_range) {
    url.searchParams.set("year_made_from", String(yearOf(q.date_range.start)));
    url.searchParams.set("year_made_to", String(yearOf(q.date_range.end)));
  }
  url.searchParams.set("page_size", String(opts.perPage ?? 10));
  return url.toString();
}

export function vamObjectUrl(systemNumber: string, baseUrl = VAM_BASE): string {
  return new URL(`/v2/museumobject/${encodeURIComponent(systemNumber)}`, baseUrl).toString();
}

/** "<association>: <value>" context for a field, taken verbatim from the record. */
function association(obj: Record<string, unknown>, path: string): Omit<FieldValue, "path" | "text"> {
  const a = getPath(obj, `${path}.association.text`);
  return typeof a === "string" && a.trim() ? { context: `association: ${a}` } : {};
}

function listLength(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  return Array.isArray(v) ? v.length : 0;
}

export function vamFields(obj: Record<string, unknown>): FieldValue[] {
  const fields: FieldValue[] = [];
  const each = (key: string, sub: string, ctx: (i: number) => Omit<FieldValue, "path" | "text"> = () => ({})) => {
    for (let i = 0; i < listLength(obj, key); i++) fields.push(...textField(obj, `${key}[${i}].${sub}`, ctx(i)));
  };
  each("titles", "title");
  each("artistMakerPerson", "name.text", (i) => association(obj, `artistMakerPerson[${i}]`));
  each("artistMakerPerson", "note");
  each("productionDates", "date.text", (i) => association(obj, `productionDates[${i}]`));
  each("placesOfOrigin", "place.text", (i) => association(obj, `placesOfOrigin[${i}]`));
  each("marksAndInscriptions", "content");
  each("categories", "text");
  fields.push(...FIELDS.flatMap((f) => textField(obj, f)));
  each("bibliographicReferences", "free", () => ({ html: true }));
  return fields;
}

/** V&A images carry a copyright line, so the record never proposes one as open. */
export function vamRights(meta: z.infer<typeof Meta>): Rights | null {
  const copyright = meta.images?._images_meta?.[0]?.copyright?.trim();
  if (!copyright) return null;
  return {
    status: "restricted",
    field: "meta.images._images_meta[0].copyright",
    value: copyright,
    note: "V&A API terms: non-commercial reuse only, no caching beyond four weeks",
  };
}

function productionDate(obj: VamObject): RecordDate | null {
  const d = obj.productionDates?.[0]?.date;
  const year = (s: string | null | undefined) => (s && /^\d{4}/.test(s) ? yearOf(s) : null);
  return yearRange(year(d?.earliest), year(d?.latest));
}

export function vamToSourceRecord(body: unknown, requestUrl: string, retrievedAt: string): SourceRecord | null {
  const envelope = ObjectResponse.safeParse(body);
  if (!envelope.success) return null;
  const parsed = VamObject.safeParse(envelope.data.record);
  if (!parsed.success) return null;
  const obj = parsed.data;
  const { meta } = envelope.data;

  // Many prints have no title of their own; the object type is the honest fallback.
  const title = obj.titles?.find((t) => t.title?.trim())?.title?.trim() || obj.objectType?.trim();
  if (!title) return null;
  const sys = obj.systemNumber;
  const pageUrl = meta._links?.collection_page?.href ?? `https://collections.vam.ac.uk/item/${sys}/`;
  const creators = (obj.artistMakerPerson ?? []).map((p) => p.name?.text?.trim()).filter((n): n is string => !!n);

  const checked = SourceRecord.safeParse({
    id: `vam:${sys}`,
    source_id: "vam",
    title,
    creators,
    date: productionDate(obj),
    date_text: obj.productionDates?.[0]?.date?.text?.trim() || null,
    place_text: obj.placesOfOrigin?.[0]?.place?.text?.trim() || null,
    url: pageUrl,
    doi: null,
    open_access_url: null,
    image_url: null,
    rights: vamRights(meta),
    source_links: [{ source_id: "vam", external_id: sys, url: pageUrl }],
    raw_metadata: { object: envelope.data.record as Record<string, unknown>, request_url: requestUrl },
    retrieved_at: retrievedAt,
  });
  if (!checked.success) {
    log.warn("dropping V&A object that failed validation", { id: sys, issues: checked.error.issues.length });
    return null;
  }
  return checked.data;
}

export class VamAdapter implements SourceAdapter {
  readonly id = "vam";
  readonly holds = "objects" as const;
  readonly kind = "archival" as const;
  private readonly now: () => Date;

  constructor(private readonly opts: MuseumOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  /** Search lists summaries, so each hit is fetched in full for its quotable fields. */
  async search(q: SubQuery): Promise<SourceRecord[]> {
    const url = buildVamSearchUrl(q, this.opts);
    const body = SearchResponse.parse(await this.opts.http.getJson(url));
    const records: SourceRecord[] = [];
    for (const hit of body.records) {
      const rec = await this.lookup(hit.systemNumber);
      if (rec) records.push(rec);
    }
    return records;
  }

  async lookup(systemNumber: string): Promise<SourceRecord | null> {
    if (!/^O\d+$/.test(systemNumber)) return null;
    const url = vamObjectUrl(systemNumber, this.opts.baseUrl);
    try {
      return vamToSourceRecord(await this.opts.http.getJson(url), url, this.now().toISOString());
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  fetchPassages(rec: SourceRecord, terms: string[]): Promise<Passage[]> {
    const { object, request_url } = rec.raw_metadata as { object?: Record<string, unknown>; request_url?: string };
    if (!object) return Promise.resolve([]);
    return Promise.resolve(fieldPassages(rec, vamFields(object), terms, request_url ?? rec.url));
  }
}
