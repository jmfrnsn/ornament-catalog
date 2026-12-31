import { z } from "zod";
import type { HttpClient } from "../../http/client.js";
import { log } from "../../log.js";
import { IsoPartialDate, SourceRecord, type Passage, type Rights, type SubQuery } from "../../schemas.js";
import { fieldPassages, getPath, yearOf, type FieldValue } from "../museums/fields.js";
import type { SourceAdapter } from "../types.js";
import { listFields, ocrPassages, strings } from "./ocr.js";

// Library of Congress through the loc.gov JSON API (https://www.loc.gov/apis/json-and-yaml/).
// www.loc.gov/robots.txt disallows /search, so each format uses its collection
// or format endpoint. The legacy chroniclingamerica.loc.gov API was retired in 2025.
export const LOC_BASE = "https://www.loc.gov";
const TILE_HOST = "tile.loc.gov";
const WORD_COORDINATES = `https://${TILE_HOST}/text-services/word-coordinates-service`;

export interface LocOptions {
  http: HttpClient;
  perPage?: number;
  baseUrl?: string;
  now?: () => Date;
}

type LocResult = Record<string, unknown>;

const SearchResponse = z.object({ results: z.array(z.record(z.unknown())) });

export function buildLocSearchUrl(path: string, q: Pick<SubQuery, "keywords" | "date_range">, opts: Pick<LocOptions, "perPage" | "baseUrl"> = {}): string {
  const url = new URL(path, opts.baseUrl ?? LOC_BASE);
  url.searchParams.set("q", q.keywords.join(" "));
  if (q.date_range) url.searchParams.set("dates", `${yearOf(q.date_range.start)}/${yearOf(q.date_range.end)}`);
  url.searchParams.set("fo", "json");
  url.searchParams.set("c", String(opts.perPage ?? 5));
  url.searchParams.set("at", "results,pagination");
  return url.toString();
}

/** loc.gov ids are http URLs; the same resource is served over https. */
function canonicalUrl(id: string): string | null {
  const url = id.replace(/^http:\/\//, "https://").replace(/^\/\//, "https://");
  return URL.canParse(url) ? url : null;
}

function itemKey(result: LocResult, url: string): string | null {
  const pageId = strings(result.page_id)[0];
  if (pageId) return pageId;
  return new URL(url).pathname.match(/\/item\/([^/]+)\/?$/)?.[1] ?? null;
}

function locRights(result: LocResult): Rights | null {
  const advisory = strings(getPath(result, "item.rights_advisory"))[0];
  return advisory ? { status: "unknown", field: "item.rights_advisory", value: advisory, note: null } : null;
}

export function locToSourceRecord(sourceId: string, result: LocResult, requestUrl: string, retrievedAt: string): SourceRecord | null {
  const id = strings(result.id)[0];
  const title = strings(result.title)[0]?.trim();
  const url = id ? canonicalUrl(id) : null;
  if (!url || !title) return null;
  const key = itemKey(result, url);
  if (!key) return null;
  const dateText = strings(result.date)[0]?.trim() || null;

  const checked = SourceRecord.safeParse({
    id: `${sourceId}:${key}`,
    source_id: sourceId,
    title,
    creators: strings(getPath(result, "item.contributors")).map((c) => c.trim()),
    date: dateText && IsoPartialDate.safeParse(dateText).success ? dateText : null,
    date_text: dateText,
    // loc.gov gives a newspaper's city and a book's imprint; neither is a place of production.
    place_text: null,
    url,
    doi: null,
    open_access_url: url,
    image_url: null,
    rights: locRights(result),
    source_links: [{ source_id: sourceId, external_id: key, url }],
    raw_metadata: { result, request_url: requestUrl },
    retrieved_at: retrievedAt,
  });
  if (!checked.success) {
    log.warn("dropping loc.gov result that failed validation", { id: key, issues: checked.error.issues.length });
    return null;
  }
  return checked.data;
}

/** Shared search and field handling; each format adds its own text, if any. */
abstract class LocFormatAdapter implements SourceAdapter {
  abstract readonly id: string;
  readonly kind = "archival" as const;
  protected abstract readonly path: string;
  protected abstract fields(result: LocResult): FieldValue[];
  protected readonly now: () => Date;

  constructor(protected readonly opts: LocOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  async search(q: SubQuery): Promise<SourceRecord[]> {
    const url = buildLocSearchUrl(this.path, q, this.opts);
    const body = SearchResponse.parse(await this.opts.http.getJson(url));
    const retrievedAt = this.now().toISOString();
    return body.results.map((r) => locToSourceRecord(this.id, r, url, retrievedAt)).filter((r): r is SourceRecord => r !== null);
  }

  async fetchPassages(rec: SourceRecord, terms: string[]): Promise<Passage[]> {
    const { result, request_url } = rec.raw_metadata as { result?: LocResult; request_url?: string };
    if (!result) return [];
    const passages = fieldPassages(rec, this.fields(result), terms, request_url ?? rec.url);
    return [...passages, ...(await this.textPassages(rec, result, terms))];
  }

  protected textPassages(_rec: SourceRecord, _result: LocResult, _terms: string[]): Promise<Passage[]> {
    return Promise.resolve([]);
  }
}

/**
 * Full OCR text for a newspaper page. Built from the result's
 * word_coordinates_url segment; it is the same URL the page's own JSON
 * publishes as fulltext_service, which saves a slow www.loc.gov request.
 */
export function newspaperFullTextUrl(result: LocResult): string | null {
  const coords = strings(result.word_coordinates_url)[0];
  if (!coords || !URL.canParse(coords)) return null;
  const parsed = new URL(coords);
  const segment = parsed.searchParams.get("segment");
  if (parsed.hostname !== TILE_HOST || !segment || !/^\/service\/ndnp\/[\w./-]+\.xml$/.test(segment)) return null;
  return `${WORD_COORDINATES}?segment=${segment}&format=alto_xml&full_text=1`;
}

/** The sequence number in a page id like ".../ed-1/?sp=5". */
function imageNumber(rec: SourceRecord): string {
  return new URL(rec.url).searchParams.get("sp") ?? "1";
}

export class LocNewspapersAdapter extends LocFormatAdapter {
  readonly id = "loc-newspapers";
  readonly holds = "objects" as const;
  protected readonly path = "/collections/chronicling-america/";

  // The search result's `description` is a cut of the OCR; the full page text replaces it.
  protected fields(result: LocResult): FieldValue[] {
    return ["title", "partof_title", "date"].flatMap((k) => listFields(result, k));
  }

  protected override async textPassages(rec: SourceRecord, result: LocResult, terms: string[]): Promise<Passage[]> {
    const url = newspaperFullTextUrl(result);
    if (!url) return [];
    const body = z.record(z.object({ full_text: z.string().nullish() }).passthrough()).safeParse(await this.opts.http.getJson(url));
    const text = body.success ? Object.values(body.data)[0]?.full_text : undefined;
    if (!text) return [];
    const image = imageNumber(rec);
    return ocrPassages(rec, { text, kind: "page", where: `image ${image}, full text`, idPart: `image:${image}`, retrievedFrom: url }, terms);
  }
}

export class LocPhotosAdapter extends LocFormatAdapter {
  readonly id = "loc-photos";
  readonly holds = "objects" as const;
  protected readonly path = "/photos/";

  protected fields(result: LocResult): FieldValue[] {
    return ["title", "item.created_published", "item.contributors", "item.medium", "item.notes", "description", "subject"].flatMap((k) =>
      listFields(result, k),
    );
  }
}

export class LocBooksAdapter extends LocFormatAdapter {
  readonly id = "loc-books";
  protected readonly path = "/books/";
  private static readonly MAX_PASSAGES = 3;

  protected fields(result: LocResult): FieldValue[] {
    return ["title", "item.created_published", "item.contributors", "item.medium", "item.notes", "subject"].flatMap((k) => listFields(result, k));
  }

  /** The digitized copy's OCR, one entry per page image, from resources[0].fulltext_derivative. */
  protected override async textPassages(rec: SourceRecord, result: LocResult, terms: string[]): Promise<Passage[]> {
    const url = strings(getPath(result, "resources[0].fulltext_derivative"))[0];
    if (!url || !URL.canParse(url) || new URL(url).hostname !== TILE_HOST || terms.length === 0) return [];
    const body = z.record(z.object({ fulltext: z.string().nullish() }).passthrough()).safeParse(await this.opts.http.getJson(url));
    if (!body.success) return [];
    const pages = Object.entries(body.data)
      .filter(([n]) => /^\d+$/.test(n))
      .sort(([a], [b]) => Number(a) - Number(b));
    const passages: Passage[] = [];
    for (const [n, page] of pages) {
      if (passages.length >= LocBooksAdapter.MAX_PASSAGES) break;
      const text = page.fulltext ?? "";
      const found = ocrPassages(rec, { text, kind: "page", where: `image ${n}`, idPart: `image:${n}`, retrievedFrom: url }, terms, { maxSpans: 1 });
      passages.push(...found.slice(0, LocBooksAdapter.MAX_PASSAGES - passages.length));
    }
    return passages;
  }
}
