import { z } from "zod";
import type { HttpClient } from "../../http/client.js";
import { HttpError } from "../../http/errors.js";
import { log } from "../../log.js";
import { SourceRecord, type Passage, type Rights, type SubQuery } from "../../schemas.js";
import type { SourceAdapter } from "../types.js";
import { fieldPassages, textField, yearOf, yearRange, type FieldValue, type MuseumOptions } from "./fields.js";

export const ARTIC_BASE = "https://api.artic.edu";
const IIIF_BASE = "https://www.artic.edu/iiif/2";

// Requested explicitly: the default response omits several of these and adds large unused ones.
export const ARTIC_FIELDS = [
  "id",
  "title",
  "main_reference_number",
  "date_display",
  "date_start",
  "date_end",
  "artist_display",
  "artist_titles",
  "place_of_origin",
  "medium_display",
  "dimensions",
  "inscriptions",
  "credit_line",
  "publication_history",
  "exhibition_history",
  "provenance_text",
  "description",
  "classification_title",
  "style_title",
  "department_title",
  "is_public_domain",
  "image_id",
].join(",");

// Short fields are quoted whole; the history fields are long and cut around the terms.
const FIELDS = [
  "title",
  "date_display",
  "artist_display",
  "place_of_origin",
  "medium_display",
  "dimensions",
  "inscriptions",
  "credit_line",
  "main_reference_number",
  "classification_title",
  "style_title",
  "department_title",
  "provenance_text",
  "publication_history",
  "exhibition_history",
];

export const ArticArtwork = z
  .object({
    id: z.number().int(),
    title: z.string().nullish(),
    date_display: z.string().nullish(),
    date_start: z.number().nullish(),
    date_end: z.number().nullish(),
    artist_display: z.string().nullish(),
    artist_titles: z.array(z.string()).nullish(),
    place_of_origin: z.string().nullish(),
    is_public_domain: z.boolean().nullish(),
    image_id: z.string().nullish(),
  })
  .passthrough();
export type ArticArtwork = z.infer<typeof ArticArtwork>;

const Info = z.object({ license_text: z.string().nullish() }).passthrough().nullish();
const OneResponse = z.object({ data: z.unknown(), info: Info });
const SearchResponse = z.object({ data: z.array(z.unknown()), info: Info });

/** AIC asks for this header, with a project name and contact email, on every request. */
export function articHeaders(http: HttpClient): Record<string, string> {
  return { "AIC-User-Agent": http.userAgent };
}

export function buildArticSearchUrl(q: Pick<SubQuery, "keywords" | "date_range">, opts: Pick<MuseumOptions, "perPage" | "baseUrl"> = {}): string {
  const url = new URL("/api/v1/artworks/search", opts.baseUrl ?? ARTIC_BASE);
  url.searchParams.set("q", q.keywords.join(" "));
  if (q.date_range) {
    // Overlap test: the work's span touches the requested period.
    url.searchParams.set("query[bool][filter][0][range][date_end][gte]", String(yearOf(q.date_range.start)));
    url.searchParams.set("query[bool][filter][1][range][date_start][lte]", String(yearOf(q.date_range.end)));
  }
  url.searchParams.set("limit", String(opts.perPage ?? 10));
  url.searchParams.set("fields", ARTIC_FIELDS);
  return url.toString();
}

export function articArtworkUrl(id: string | number, baseUrl = ARTIC_BASE): string {
  const url = new URL(`/api/v1/artworks/${id}`, baseUrl);
  url.searchParams.set("fields", ARTIC_FIELDS);
  return url.toString();
}

export function articFields(obj: Record<string, unknown>): FieldValue[] {
  return [...FIELDS.flatMap((f) => textField(obj, f)), ...textField(obj, "description", { html: true, context: "CC-BY 4.0" })];
}

export function articRights(obj: ArticArtwork, licenseText: string | null | undefined): Rights | null {
  if (typeof obj.is_public_domain !== "boolean") return null;
  return {
    status: obj.is_public_domain ? "public_domain" : "restricted",
    field: "is_public_domain",
    value: String(obj.is_public_domain),
    note: licenseText?.trim() || null,
  };
}

export function articToSourceRecord(raw: unknown, licenseText: string | null | undefined, requestUrl: string, retrievedAt: string): SourceRecord | null {
  const parsed = ArticArtwork.safeParse(raw);
  if (!parsed.success) return null;
  const obj = parsed.data;
  const title = obj.title?.trim();
  if (!title) return null;

  const id = String(obj.id);
  const pageUrl = `https://www.artic.edu/artworks/${id}`;
  // artist_display reads "Paul Flindt\nGerman, active 1592-1618"; the name is its first line.
  const firstLine = obj.artist_display?.split("\n")[0]?.trim();
  const creators = obj.artist_titles?.length ? obj.artist_titles : firstLine ? [firstLine] : [];
  const rights = articRights(obj, licenseText);
  const image = rights?.status === "public_domain" && obj.image_id ? `${IIIF_BASE}/${obj.image_id}/full/843,/0/default.jpg` : null;

  const checked = SourceRecord.safeParse({
    id: `artic:${id}`,
    source_id: "artic",
    title,
    creators,
    // date_start/date_end can be filled from the artist's active years even when
    // date_display is "n.d.", so date_text is what a reader should see.
    date: yearRange(obj.date_start, obj.date_end),
    date_text: obj.date_display?.trim() || null,
    place_text: obj.place_of_origin?.trim() || null,
    url: pageUrl,
    doi: null,
    open_access_url: null,
    image_url: image,
    rights,
    source_links: [{ source_id: "artic", external_id: id, url: pageUrl }],
    raw_metadata: { object: raw as Record<string, unknown>, request_url: requestUrl },
    retrieved_at: retrievedAt,
  });
  if (!checked.success) {
    log.warn("dropping AIC artwork that failed validation", { id, issues: checked.error.issues.length });
    return null;
  }
  return checked.data;
}

export class ArticAdapter implements SourceAdapter {
  readonly id = "artic";
  readonly holds = "objects" as const;
  readonly kind = "archival" as const;
  private readonly now: () => Date;

  constructor(private readonly opts: MuseumOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  async search(q: SubQuery): Promise<SourceRecord[]> {
    const url = buildArticSearchUrl(q, this.opts);
    const body = SearchResponse.parse(await this.opts.http.getJson(url, { headers: articHeaders(this.opts.http) }));
    const at = this.now().toISOString();
    return body.data.map((a) => articToSourceRecord(a, body.info?.license_text, url, at)).filter((r): r is SourceRecord => r !== null);
  }

  async lookup(artworkId: string): Promise<SourceRecord | null> {
    if (!/^\d+$/.test(artworkId)) return null;
    const url = articArtworkUrl(artworkId, this.opts.baseUrl);
    try {
      const body = OneResponse.parse(await this.opts.http.getJson(url, { headers: articHeaders(this.opts.http) }));
      return articToSourceRecord(body.data, body.info?.license_text, url, this.now().toISOString());
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  fetchPassages(rec: SourceRecord, terms: string[]): Promise<Passage[]> {
    const { object, request_url } = rec.raw_metadata as { object?: Record<string, unknown>; request_url?: string };
    if (!object) return Promise.resolve([]);
    return Promise.resolve(fieldPassages(rec, articFields(object), terms, request_url ?? rec.url));
  }
}
