import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { log } from "../../log.js";
import { SourceRecord, type Passage, type Rights, type SubQuery } from "../../schemas.js";
import type { SourceAdapter } from "../types.js";
import { fieldPassages, textField, yearOf, yearRange, type FieldValue, type MuseumOptions } from "./fields.js";

export const CLEVELAND_BASE = "https://openaccess-api.clevelandart.org";

const FIELDS = [
  "title",
  "tombstone",
  "creation_date",
  "technique",
  "measurements",
  "type",
  "department",
  "collection",
  "creditline",
  "accession_number",
  "series",
  "state_of_the_work",
  "edition",
  "find_spot",
];

// Prose fields. Some carry HTML; citations use <em> for titles.
const HTML_FIELDS = ["description", "wall_description", "digital_description", "fun_fact"];

export const ClevelandArtwork = z
  .object({
    id: z.number().int().nullish(),
    accession_number: z.string(),
    title: z.string().nullish(),
    creation_date: z.string().nullish(),
    creation_date_earliest: z.number().nullish(),
    creation_date_latest: z.number().nullish(),
    creators: z
      .array(z.object({ name: z.string().nullish(), description: z.string().nullish(), role: z.string().nullish() }).passthrough())
      .nullish(),
    share_license_status: z.string().nullish(),
    url: z.string().nullish(),
    images: z
      .object({ web: z.object({ url: z.string().nullish() }).passthrough().nullish() })
      .passthrough()
      .nullish(),
  })
  .passthrough();
export type ClevelandArtwork = z.infer<typeof ClevelandArtwork>;

const OneResponse = z.object({ data: z.unknown() });
const SearchResponse = z.object({ data: z.array(z.unknown()) });

export function buildClevelandSearchUrl(q: Pick<SubQuery, "keywords" | "date_range">, opts: Pick<MuseumOptions, "perPage" | "baseUrl"> = {}): string {
  const url = new URL("/api/artworks/", opts.baseUrl ?? CLEVELAND_BASE);
  url.searchParams.set("q", q.keywords.join(" "));
  if (q.date_range) {
    url.searchParams.set("created_after", String(yearOf(q.date_range.start)));
    url.searchParams.set("created_before", String(yearOf(q.date_range.end)));
  }
  url.searchParams.set("limit", String(opts.perPage ?? 10));
  return url.toString();
}

export function clevelandArtworkUrl(accession: string, baseUrl = CLEVELAND_BASE): string {
  return new URL(`/api/artworks/${encodeURIComponent(accession)}`, baseUrl).toString();
}

function arrayFields(obj: Record<string, unknown>, key: string, inner: string, extra: Omit<FieldValue, "path" | "text"> = {}): FieldValue[] {
  const items = obj[key];
  if (!Array.isArray(items)) return [];
  return items.flatMap((_, i) => textField(obj, inner ? `${key}[${i}].${inner}` : `${key}[${i}]`, extra));
}

export function clevelandFields(obj: Record<string, unknown>): FieldValue[] {
  const creators = Array.isArray(obj.creators) ? obj.creators : [];
  return [
    ...FIELDS.flatMap((f) => textField(obj, f)),
    ...creators.flatMap((c: unknown, i) => {
      const role = (c as { role?: unknown }).role;
      return textField(obj, `creators[${i}].description`, typeof role === "string" && role ? { context: `role: ${role}` } : {});
    }),
    // CMA's culture reads "Italy" or "Czechoslovakia, 20th century": a cultural
    // attribution, quoted under its own name and never treated as a place of making.
    ...arrayFields(obj, "culture", ""),
    ...arrayFields(obj, "inscriptions", "inscription"),
    ...arrayFields(obj, "inscriptions", "inscription_translation"),
    ...arrayFields(obj, "provenance", "description"),
    ...arrayFields(obj, "citations", "citation", { html: true }),
    ...HTML_FIELDS.flatMap((f) => textField(obj, f, { html: true })),
  ];
}

export function clevelandRights(obj: ClevelandArtwork): Rights | null {
  const value = obj.share_license_status?.trim();
  if (!value) return null;
  const status = value === "CC0" ? "cc0" : value === "Copyrighted" ? "restricted" : "unknown";
  return { status, field: "share_license_status", value, note: null };
}

export function clevelandToSourceRecord(raw: unknown, requestUrl: string, retrievedAt: string): SourceRecord | null {
  const parsed = ClevelandArtwork.safeParse(raw);
  if (!parsed.success) return null;
  const obj = parsed.data;
  const title = obj.title?.trim();
  if (!title) return null;

  const accession = obj.accession_number;
  const pageUrl = obj.url && URL.canParse(obj.url) ? obj.url : `https://clevelandart.org/art/${encodeURIComponent(accession)}`;
  const creators = (obj.creators ?? []).map((c) => c.name?.trim() ?? "").filter(Boolean);
  const rights = clevelandRights(obj);
  const web = obj.images?.web?.url;
  const image = rights?.status === "cc0" && web && URL.canParse(web) ? web : null;

  const checked = SourceRecord.safeParse({
    id: `cleveland:${accession}`,
    source_id: "cleveland",
    title,
    creators,
    date: yearRange(obj.creation_date_earliest, obj.creation_date_latest),
    date_text: obj.creation_date?.trim() || null,
    // The API has no place-of-making field for prints and drawings.
    place_text: null,
    url: pageUrl,
    doi: null,
    open_access_url: null,
    image_url: image,
    rights,
    source_links: [{ source_id: "cleveland", external_id: accession, url: pageUrl }],
    raw_metadata: { object: raw as Record<string, unknown>, request_url: requestUrl },
    retrieved_at: retrievedAt,
  });
  if (!checked.success) {
    log.warn("dropping Cleveland artwork that failed validation", { accession, issues: checked.error.issues.length });
    return null;
  }
  return checked.data;
}

export class ClevelandAdapter implements SourceAdapter {
  readonly id = "cleveland";
  readonly holds = "objects" as const;
  readonly kind = "archival" as const;
  private readonly now: () => Date;

  constructor(private readonly opts: MuseumOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  async search(q: SubQuery): Promise<SourceRecord[]> {
    const url = buildClevelandSearchUrl(q, this.opts);
    const body = SearchResponse.parse(await this.opts.http.getJson(url));
    const at = this.now().toISOString();
    return body.data.map((a) => clevelandToSourceRecord(a, url, at)).filter((r): r is SourceRecord => r !== null);
  }

  /** Takes the accession number ("1992.35"), which is what catalog URLs carry. */
  async lookup(accession: string): Promise<SourceRecord | null> {
    if (!/^[\w.-]+$/.test(accession)) return null;
    const url = clevelandArtworkUrl(accession, this.opts.baseUrl);
    try {
      const body = OneResponse.parse(await this.opts.http.getJson(url));
      return clevelandToSourceRecord(body.data, url, this.now().toISOString());
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  fetchPassages(rec: SourceRecord, terms: string[]): Promise<Passage[]> {
    const { object, request_url } = rec.raw_metadata as { object?: Record<string, unknown>; request_url?: string };
    if (!object) return Promise.resolve([]);
    return Promise.resolve(fieldPassages(rec, clevelandFields(object), terms, request_url ?? rec.url));
  }
}
