import { z } from "zod";
import type { HttpClient } from "../../http/client.js";
import { log } from "../../log.js";
import { SourceRecord, type Passage, type Rights, type SubQuery } from "../../schemas.js";
import { fieldPassages, yearOf, type FieldValue } from "../museums/fields.js";
import type { SourceAdapter } from "../types.js";
import { listFields, ocrPassages, strings } from "./ocr.js";

// Internet Archive: advancedsearch for discovery, the metadata API to find an
// item's OCR text file, and /download for the text itself.
// Docs: https://archive.org/help/aboutsearch.htm and https://archive.org/developers/md-read.html
export const IA_BASE = "https://archive.org";

const FIELDS = ["identifier", "title", "creator", "date", "year", "publisher", "language", "subject", "description", "licenseurl", "rights", "possible-copyright-status"];

export interface ArchiveOptions {
  http: HttpClient;
  perPage?: number;
  baseUrl?: string;
  now?: () => Date;
}

const SearchResponse = z.object({
  response: z.object({ numFound: z.number(), docs: z.array(z.record(z.unknown())) }),
});

const MetadataResponse = z
  .object({
    is_dark: z.boolean().nullish(),
    metadata: z.record(z.unknown()).nullish(),
    files: z.array(z.object({ name: z.string(), format: z.string().nullish(), private: z.unknown().optional() }).passthrough()).nullish(),
  })
  .passthrough();

/** Lucene query: keywords ANDed, multiword ones as phrases, texts only. */
export function iaQuery(q: Pick<SubQuery, "keywords" | "date_range">): string {
  const terms = q.keywords
    .map((k) => k.replace(/["():\\[\]{}]/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((k) => (k.includes(" ") ? `"${k}"` : k));
  const parts = [...terms, "mediatype:texts"];
  if (q.date_range) parts.push(`year:[${yearOf(q.date_range.start)} TO ${yearOf(q.date_range.end)}]`);
  return parts.join(" AND ");
}

export function buildIaSearchUrl(q: Pick<SubQuery, "keywords" | "date_range">, opts: Pick<ArchiveOptions, "perPage" | "baseUrl"> = {}): string {
  const url = new URL("/advancedsearch.php", opts.baseUrl ?? IA_BASE);
  url.searchParams.set("q", iaQuery(q));
  for (const f of FIELDS) url.searchParams.append("fl[]", f);
  url.searchParams.set("rows", String(opts.perPage ?? 5));
  url.searchParams.set("output", "json");
  return url.toString();
}

/** advancedsearch for one item, so lookups return the same fields as search. */
export function buildIaLookupUrl(identifier: string, baseUrl = IA_BASE): string {
  const url = new URL("/advancedsearch.php", baseUrl);
  url.searchParams.set("q", `identifier:${identifier}`);
  for (const f of FIELDS) url.searchParams.append("fl[]", f);
  url.searchParams.set("rows", "1");
  url.searchParams.set("output", "json");
  return url.toString();
}

export function iaMetadataUrl(identifier: string, baseUrl = IA_BASE): string {
  return new URL(`/metadata/${encodeURIComponent(identifier)}`, baseUrl).toString();
}

export function iaDownloadUrl(identifier: string, file: string, baseUrl = IA_BASE): string {
  const path = file.split("/").map(encodeURIComponent).join("/");
  return new URL(`/download/${encodeURIComponent(identifier)}/${path}`, baseUrl).toString();
}

export function iaFields(doc: Record<string, unknown>): FieldValue[] {
  return ["title", "creator", "publisher", "description", "subject"].flatMap((k) => listFields(doc, k));
}

export function iaRights(doc: Record<string, unknown>): Rights | null {
  const license = strings(doc.licenseurl)[0];
  if (license) {
    const status = /publicdomain\/zero/.test(license) ? "cc0" : /publicdomain\/mark/.test(license) ? "public_domain" : "restricted";
    return { status, field: "licenseurl", value: license, note: null };
  }
  const estimate = strings(doc["possible-copyright-status"])[0];
  if (estimate) {
    return {
      status: "unknown",
      field: "possible-copyright-status",
      value: estimate,
      note: "The Internet Archive's own estimate, not a rights determination",
    };
  }
  const rights = strings(doc.rights)[0];
  return rights ? { status: "unknown", field: "rights", value: rights, note: null } : null;
}

export function iaToSourceRecord(doc: Record<string, unknown>, requestUrl: string, retrievedAt: string): SourceRecord | null {
  const identifier = strings(doc.identifier)[0];
  const title = strings(doc.title)[0]?.trim();
  if (!identifier || !title) return null;
  const pageUrl = `${IA_BASE}/details/${encodeURIComponent(identifier)}`;
  const year = typeof doc.year === "number" ? doc.year : Number(strings(doc.year)[0]);
  const yearText = Number.isInteger(year) && year > 0 && year < 10_000 ? String(year).padStart(4, "0") : null;

  const checked = SourceRecord.safeParse({
    id: `internetarchive:${identifier}`,
    source_id: "internetarchive",
    title,
    creators: strings(doc.creator).map((c) => c.trim()),
    date: yearText,
    // The search index pads dates to January 1, so only the year is honest.
    date_text: yearText,
    // `publisher` often names a city, but that is where the book was published.
    place_text: null,
    url: pageUrl,
    doi: null,
    open_access_url: pageUrl,
    image_url: null,
    rights: iaRights(doc),
    source_links: [{ source_id: "internetarchive", external_id: identifier, url: pageUrl }],
    raw_metadata: { doc, request_url: requestUrl },
    retrieved_at: retrievedAt,
  });
  if (!checked.success) {
    log.warn("dropping Internet Archive item that failed validation", { id: identifier, issues: checked.error.issues.length });
    return null;
  }
  return checked.data;
}

/** The item's plain OCR text file, unless the item or file is access-restricted. */
export function ocrTextFile(body: z.infer<typeof MetadataResponse>, identifier: string): string | null {
  const restricted = body.metadata?.["access-restricted-item"];
  if (body.is_dark || restricted === true || restricted === "true") return null;
  const texts = (body.files ?? []).filter((f) => f.format === "DjVuTXT" && f.private !== true && f.private !== "true");
  return (texts.find((f) => f.name === `${identifier}_djvu.txt`) ?? texts[0])?.name ?? null;
}

export class InternetArchiveAdapter implements SourceAdapter {
  readonly id = "internetarchive";
  readonly kind = "archival" as const;
  private readonly now: () => Date;

  constructor(private readonly opts: ArchiveOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  async search(q: SubQuery): Promise<SourceRecord[]> {
    const url = buildIaSearchUrl(q, this.opts);
    const body = SearchResponse.parse(await this.opts.http.getJson(url));
    const retrievedAt = this.now().toISOString();
    return body.response.docs.map((d) => iaToSourceRecord(d, url, retrievedAt)).filter((r): r is SourceRecord => r !== null);
  }

  async lookup(identifier: string): Promise<SourceRecord | null> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(identifier)) return null;
    const url = buildIaLookupUrl(identifier, this.opts.baseUrl);
    const body = SearchResponse.parse(await this.opts.http.getJson(url));
    const doc = body.response.docs.find((d) => d.identifier === identifier);
    return doc ? iaToSourceRecord(doc, url, this.now().toISOString()) : null;
  }

  async fetchPassages(rec: SourceRecord, terms: string[]): Promise<Passage[]> {
    const { doc, request_url } = rec.raw_metadata as { doc?: Record<string, unknown>; request_url?: string };
    const identifier = rec.source_links.find((l) => l.source_id === this.id)?.external_id;
    if (!doc || !identifier) return [];
    const passages = fieldPassages(rec, iaFields(doc), terms, request_url ?? rec.url);

    const metadataUrl = iaMetadataUrl(identifier, this.opts.baseUrl);
    const file = ocrTextFile(MetadataResponse.parse(await this.opts.http.getJson(metadataUrl)), identifier);
    if (!file) return passages;
    const textUrl = iaDownloadUrl(identifier, file, this.opts.baseUrl);
    const { body } = await this.opts.http.get(textUrl, { expect: "text" });
    // The plain-text OCR has no page breaks, so passages are located by character range.
    passages.push(...ocrPassages(rec, { text: body, kind: "span", where: file, idPart: "text", retrievedFrom: textUrl }, terms));
    return passages;
  }
}
