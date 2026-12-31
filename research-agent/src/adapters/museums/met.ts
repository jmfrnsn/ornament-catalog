import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { log } from "../../log.js";
import { SourceRecord, type Passage, type Rights, type SubQuery } from "../../schemas.js";
import type { SourceAdapter } from "../types.js";
import { fieldPassages, textField, yearOf, yearRange, type FieldValue, type MuseumOptions } from "./fields.js";

export const MET_BASE = "https://collectionapi.metmuseum.org";

// Lenient: the Met returns "" for empty strings and adds fields over time.
export const MetObject = z
  .object({
    objectID: z.number().int(),
    title: z.string().nullish(),
    objectDate: z.string().nullish(),
    objectBeginDate: z.number().nullish(),
    objectEndDate: z.number().nullish(),
    artistDisplayName: z.string().nullish(),
    constituents: z
      .array(z.object({ name: z.string().nullish(), role: z.string().nullish() }).passthrough())
      .nullish(),
    city: z.string().nullish(),
    state: z.string().nullish(),
    country: z.string().nullish(),
    region: z.string().nullish(),
    isPublicDomain: z.boolean().nullish(),
    primaryImageSmall: z.string().nullish(),
    objectURL: z.string().nullish(),
  })
  .passthrough();
export type MetObject = z.infer<typeof MetObject>;

const SearchResponse = z.object({ total: z.number(), objectIDs: z.array(z.number().int()).nullable() });

// Short descriptive fields, quoted whole. Order is the order passages appear in.
const FIELDS = [
  "title",
  "objectName",
  "objectDate",
  "artistDisplayName",
  "artistDisplayBio",
  "artistNationality",
  "artistPrefix",
  "artistSuffix",
  "culture",
  "period",
  "city",
  "state",
  "country",
  "region",
  "subregion",
  "locale",
  "medium",
  "dimensions",
  "portfolio",
  "creditLine",
  "accessionNumber",
  "classification",
  "department",
];

export function buildMetSearchUrl(q: Pick<SubQuery, "keywords" | "date_range">, opts: Pick<MuseumOptions, "perPage" | "baseUrl"> = {}): string {
  // v1/search was retired on 2026-10-01; v1.1 takes the same filters plus offset and limit.
  const url = new URL("/public/collection/v1.1/search", opts.baseUrl ?? MET_BASE);
  url.searchParams.set("q", q.keywords.join(" "));
  if (q.date_range) {
    url.searchParams.set("dateBegin", String(yearOf(q.date_range.start)));
    url.searchParams.set("dateEnd", String(yearOf(q.date_range.end)));
  }
  url.searchParams.set("limit", String(opts.perPage ?? 10));
  return url.toString();
}

export function metObjectUrl(objectId: string | number, baseUrl = MET_BASE): string {
  return new URL(`/public/collection/v1/objects/${objectId}`, baseUrl).toString();
}

export function metFields(obj: Record<string, unknown>): FieldValue[] {
  const fields = FIELDS.flatMap((f) => textField(obj, f));
  // Constituents carry the "After Cornelis Bos" style attributions the display name drops.
  const constituents = Array.isArray(obj.constituents) ? obj.constituents : [];
  constituents.forEach((c: unknown, i) => {
    const role = (c as { role?: unknown }).role;
    fields.push(...textField(obj, `constituents[${i}].name`, typeof role === "string" && role ? { context: `role: ${role}` } : {}));
  });
  return fields;
}

export function metRights(obj: MetObject): Rights | null {
  if (typeof obj.isPublicDomain !== "boolean") return null;
  return {
    status: obj.isPublicDomain ? "public_domain" : "restricted",
    field: "isPublicDomain",
    value: String(obj.isPublicDomain),
    note: "The Met releases object data as CC0; isPublicDomain governs the image.",
  };
}

export function metToSourceRecord(raw: unknown, requestUrl: string, retrievedAt: string): SourceRecord | null {
  const parsed = MetObject.safeParse(raw);
  if (!parsed.success) return null;
  const obj = parsed.data;
  const title = obj.title?.trim();
  if (!title) return null;

  const id = String(obj.objectID);
  const pageUrl = obj.objectURL && URL.canParse(obj.objectURL) ? obj.objectURL : `https://www.metmuseum.org/art/collection/search/${id}`;
  const names = (obj.constituents ?? []).map((c) => c.name?.trim() ?? "").filter(Boolean);
  const creators = names.length > 0 ? names : [obj.artistDisplayName?.trim() ?? ""].filter(Boolean);
  // Geography fields joined most specific first. Culture and nationality are not places.
  const place = [obj.city, obj.state, obj.country, obj.region].map((p) => p?.trim()).filter(Boolean).join(", ");
  const rights = metRights(obj);
  const image = rights?.status === "public_domain" && obj.primaryImageSmall && URL.canParse(obj.primaryImageSmall) ? obj.primaryImageSmall : null;

  const checked = SourceRecord.safeParse({
    id: `met:${id}`,
    source_id: "met",
    title,
    creators,
    date: yearRange(obj.objectBeginDate, obj.objectEndDate),
    date_text: obj.objectDate?.trim() || null,
    place_text: place || null,
    url: pageUrl,
    doi: null,
    open_access_url: null,
    image_url: image,
    rights,
    source_links: [{ source_id: "met", external_id: id, url: pageUrl }],
    raw_metadata: { object: raw as Record<string, unknown>, request_url: requestUrl },
    retrieved_at: retrievedAt,
  });
  if (!checked.success) {
    log.warn("dropping Met object that failed validation", { id, issues: checked.error.issues.length });
    return null;
  }
  return checked.data;
}

export class MetAdapter implements SourceAdapter {
  readonly id = "met";
  readonly holds = "objects" as const;
  readonly kind = "archival" as const;
  private readonly now: () => Date;

  constructor(private readonly opts: MuseumOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  async search(q: SubQuery): Promise<SourceRecord[]> {
    // q.place is not sent: most ornament prints leave the Met's geography fields empty.
    const body = SearchResponse.parse(await this.opts.http.getJson(buildMetSearchUrl(q, this.opts)));
    const ids = (body.objectIDs ?? []).slice(0, this.opts.perPage ?? 10);
    const records = await Promise.all(ids.map((id) => this.lookup(String(id))));
    return records.filter((r): r is SourceRecord => r !== null);
  }

  async lookup(objectId: string): Promise<SourceRecord | null> {
    if (!/^\d+$/.test(objectId)) return null;
    const url = metObjectUrl(objectId, this.opts.baseUrl);
    try {
      return metToSourceRecord(await this.opts.http.getJson(url), url, this.now().toISOString());
    } catch (err) {
      // The search index lists some ids whose object records are no longer public.
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  fetchPassages(rec: SourceRecord, terms: string[]): Promise<Passage[]> {
    const { object, request_url } = rec.raw_metadata as { object?: Record<string, unknown>; request_url?: string };
    if (!object) return Promise.resolve([]);
    return Promise.resolve(fieldPassages(rec, metFields(object), terms, request_url ?? rec.url));
  }
}
