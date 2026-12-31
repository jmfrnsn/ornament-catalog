import { z } from "zod";
import { findTermSpans } from "../extract/spans.js";
import type { HttpClient } from "../http/client.js";
import { HttpError } from "../http/errors.js";
import { log } from "../log.js";
import { Passage, SourceRecord, type RecordDate, type SubQuery } from "../schemas.js";
import type { SourceAdapter } from "./types.js";

export const OPENALEX_BASE = "https://api.openalex.org";

const SELECT = [
  "id",
  "ids",
  "doi",
  "display_name",
  "publication_year",
  "publication_date",
  "publication_date_precision",
  "authorships",
  "primary_location",
  "open_access",
  "best_oa_location",
  "abstract_inverted_index",
  "type",
  "relevance_score",
].join(",");

// Lenient on purpose: OpenAlex adds fields often, and missing optional ones are normal.
const Location = z
  .object({
    landing_page_url: z.string().nullish(),
    pdf_url: z.string().nullish(),
    source: z.object({ display_name: z.string().nullish() }).passthrough().nullish(),
  })
  .passthrough();

export const OpenAlexWork = z
  .object({
    id: z.string(),
    ids: z.record(z.unknown()).nullish(),
    doi: z.string().nullish(),
    display_name: z.string().nullish(),
    publication_year: z.number().int().nullish(),
    publication_date: z.string().nullish(),
    publication_date_precision: z.enum(["day", "month", "year"]).nullish(),
    authorships: z
      .array(
        z
          .object({
            author: z.object({ display_name: z.string().nullish() }).passthrough().nullish(),
            raw_author_name: z.string().nullish(),
          })
          .passthrough(),
      )
      .nullish(),
    primary_location: Location.nullish(),
    best_oa_location: Location.nullish(),
    open_access: z.object({ oa_url: z.string().nullish(), is_oa: z.boolean().nullish() }).passthrough().nullish(),
    abstract_inverted_index: z.record(z.array(z.number().int())).nullish(),
    type: z.string().nullish(),
    relevance_score: z.number().nullish(),
  })
  .passthrough();
export type OpenAlexWork = z.infer<typeof OpenAlexWork>;

const WorksResponse = z.object({
  meta: z.object({ count: z.number().nullish() }).passthrough(),
  results: z.array(z.unknown()),
});

export interface OpenAlexOptions {
  http: HttpClient;
  apiKey?: string;
  /** Sent only when there is no API key; see README on the retired polite pool. */
  mailto?: string;
  perPage?: number;
  baseUrl?: string;
  now?: () => Date;
}

/** Keywords are ANDed; multiword keywords become quoted phrases. Capped to stay in the normal rate class. */
export function searchExpression(keywords: string[], join: "AND" | "OR" = "AND"): string {
  const terms = keywords
    .map((k) => k.replace(/["()]/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, join === "OR" ? 6 : 5)
    .map((k) => (k.includes(" ") ? `"${k}"` : k));
  return terms.join(join === "AND" ? " " : " OR ");
}

export function buildSearchUrl(keywords: string[], opts: Pick<OpenAlexOptions, "apiKey" | "mailto" | "perPage" | "baseUrl">, join: "AND" | "OR" = "AND"): string {
  const url = new URL("/works", opts.baseUrl ?? OPENALEX_BASE);
  url.searchParams.set("search", searchExpression(keywords, join));
  url.searchParams.set("filter", "is_retracted:false");
  url.searchParams.set("per_page", String(opts.perPage ?? 10));
  url.searchParams.set("select", SELECT);
  if (opts.mailto && !opts.apiKey) url.searchParams.set("mailto", opts.mailto);
  return url.toString();
}

export function normalizeDoi(doi: string | null | undefined): string | null {
  if (!doi) return null;
  const bare = doi.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").replace(/^doi:/i, "").toLowerCase();
  return /^10\.\d{4,9}\/\S+$/.test(bare) ? bare : null;
}

/** Uses publication_date_precision so a year-only record is not reported as January 1. */
export function workDate(work: OpenAlexWork): RecordDate | null {
  const date = work.publication_date;
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    if (work.publication_date_precision === "day") return date;
    if (work.publication_date_precision === "month") return date.slice(0, 7);
    return date.slice(0, 4);
  }
  return work.publication_year ? String(work.publication_year) : null;
}

/** Rebuilds the abstract from OpenAlex's inverted index (word to positions). */
export function rebuildAbstract(index: Record<string, number[]> | null | undefined): string | null {
  if (!index) return null;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) {
    for (const p of positions) words[p] = word;
  }
  const text = words.filter((w) => w !== undefined).join(" ").trim();
  return text.length > 0 ? text : null;
}

function shortId(openAlexId: string): string {
  return openAlexId.replace(/^https?:\/\/openalex\.org\//, "");
}

export function toSourceRecord(raw: unknown, requestUrl: string, retrievedAt: string): SourceRecord | null {
  const parsed = OpenAlexWork.safeParse(raw);
  if (!parsed.success) return null;
  const work = parsed.data;
  const title = work.display_name?.trim();
  if (!title) return null;

  const id = shortId(work.id);
  const pageUrl = `https://openalex.org/${id}`;
  const links: SourceRecord["source_links"] = [{ source_id: "openalex", external_id: id, url: pageUrl }];
  const arxivUrl = typeof work.ids?.arxiv === "string" ? work.ids.arxiv : undefined;
  const arxivId = arxivUrl?.match(/arxiv\.org\/abs\/(.+)$/)?.[1];
  if (arxivUrl && arxivId) links.push({ source_id: "arxiv", external_id: arxivId, url: arxivUrl });

  const creators = (work.authorships ?? [])
    .map((a) => a.author?.display_name ?? a.raw_author_name ?? "")
    .map((n) => n.trim())
    .filter(Boolean);

  const oaUrl = work.best_oa_location?.pdf_url ?? work.open_access?.oa_url ?? work.best_oa_location?.landing_page_url ?? null;

  const date = workDate(work);
  const record = {
    id: `openalex:${id}`,
    source_id: "openalex",
    title,
    creators,
    date,
    // OpenAlex pads partial dates to the 1st, so the honest display text is the trimmed date.
    date_text: typeof date === "string" ? date : null,
    place_text: null,
    url: pageUrl,
    doi: normalizeDoi(work.doi),
    open_access_url: oaUrl && URL.canParse(oaUrl) ? oaUrl : null,
    image_url: null,
    rights: null,
    source_links: links,
    raw_metadata: { work: raw as Record<string, unknown>, request_url: requestUrl },
    retrieved_at: retrievedAt,
  };
  const checked = SourceRecord.safeParse(record);
  if (!checked.success) {
    log.warn("dropping OpenAlex work that failed validation", { id, issues: checked.error.issues.length });
    return null;
  }
  return checked.data;
}

export class OpenAlexAdapter implements SourceAdapter {
  readonly id = "openalex";
  readonly kind = "scholarly" as const;
  private readonly now: () => Date;

  constructor(private readonly opts: OpenAlexOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  async search(q: SubQuery): Promise<SourceRecord[]> {
    // date_range and place describe the period under study, not when scholarship
    // was published, so they are not applied as OpenAlex filters.
    const records = await this.query(q.keywords, "AND");
    if (records.length >= 3 || q.keywords.length < 2) return records;
    // Too few hits for the strict query: widen once with OR, keeping strict hits first.
    const wider = await this.query(q.keywords, "OR");
    const seen = new Set(records.map((r) => r.id));
    return [...records, ...wider.filter((r) => !seen.has(r.id))];
  }

  fetchPassages(rec: SourceRecord, terms: string[]): Promise<Passage[]> {
    const work = OpenAlexWork.safeParse((rec.raw_metadata as { work?: unknown }).work);
    const abstract = work.success ? rebuildAbstract(work.data.abstract_inverted_index) : null;
    if (!abstract) return Promise.resolve([]);

    const spans = findTermSpans(abstract, terms, { contextSentences: 1, maxSpans: 3 });
    const chosen = spans.length > 0 ? spans : [{ start: 0, end: Math.min(abstract.length, 1_200) }];
    return Promise.resolve(chosen.map((s) =>
      Passage.parse({
        id: `${rec.id}#abstract:${s.start}-${s.end}`,
        record_id: rec.id,
        text: abstract.slice(s.start, s.end),
        locator: { kind: "abstract", value: "abstract, rebuilt from the OpenAlex inverted index (spacing may differ from print)" },
        char_offsets: s,
        is_ocr: false,
        retrieved_from: (rec.raw_metadata as { request_url?: string }).request_url ?? rec.url,
      }),
    ));
  }

  private async query(keywords: string[], join: "AND" | "OR"): Promise<SourceRecord[]> {
    const url = buildSearchUrl(keywords, this.opts, join);
    const headers = this.opts.apiKey ? { Authorization: `Bearer ${this.opts.apiKey}` } : undefined;
    let json: unknown;
    try {
      json = await this.opts.http.getJson(url, { headers });
    } catch (err) {
      if (err instanceof HttpError && err.status === 429) {
        const hint = this.opts.apiKey ? "this key's daily budget is spent" : "the keyless budget for this network is spent; set OPENALEX_API_KEY";
        throw new Error(`OpenAlex refused the request (${hint}). ${err.message}`, { cause: err });
      }
      throw err;
    }
    const body = WorksResponse.parse(json);
    const retrievedAt = this.now().toISOString();
    return body.results.map((w) => toSourceRecord(w, url, retrievedAt)).filter((r): r is SourceRecord => r !== null);
  }
}
