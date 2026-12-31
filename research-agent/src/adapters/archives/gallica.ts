import type { HttpClient } from "../../http/client.js";
import { log } from "../../log.js";
import { SourceRecord, type Passage, type RecordDate, type Rights, type SubQuery } from "../../schemas.js";
import { decodeEntities, fieldPassages, yearOf, type FieldValue } from "../museums/fields.js";
import type { SourceAdapter } from "../types.js";
import { ocrPassages } from "./ocr.js";

// Gallica (BnF) through the openapi.bnf.fr gateway, which replaced the
// gallica.bnf.fr API endpoints. Docs: https://api.bnf.fr/fr/rechercher-des-documents-dans-gallica
// and https://api.bnf.fr/fr/rechercher-et-recuperer-le-texte-des-documents-gallica
export const GALLICA_API = "https://openapi.bnf.fr";
const SRU_PATH = "/recherche/sru/gallica/1.0.0/sru";
const OCCURRENCE_PATH = "/occurence/texte/gallica/1.0.0/ContentSearch";
const ARK_PREFIX = "ark:/12148/";

/** Views whose OCR is fetched per document. Page text is limited to 20 requests a minute. */
const MAX_VIEWS = 2;

export interface GallicaOptions {
  http: HttpClient;
  perPage?: number;
  baseUrl?: string;
  now?: () => Date;
}

/** Dublin Core fields of one SRU record, values decoded but otherwise as published. */
export type DcFields = Record<string, string[]>;

function cqlString(s: string): string {
  return `"${s.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim()}"`;
}

export function gallicaCql(q: Pick<SubQuery, "keywords" | "date_range">): string {
  const parts = q.keywords.map((k) => `gallica all ${cqlString(k)}`);
  if (q.date_range) {
    parts.push(`dc.date >= ${cqlString(String(yearOf(q.date_range.start)))}`, `dc.date <= ${cqlString(String(yearOf(q.date_range.end)))}`);
  }
  return parts.join(" and ");
}

export function buildGallicaSearchUrl(q: Pick<SubQuery, "keywords" | "date_range">, opts: Pick<GallicaOptions, "perPage" | "baseUrl"> = {}): string {
  const url = new URL(SRU_PATH, opts.baseUrl ?? GALLICA_API);
  url.searchParams.set("version", "1.2");
  url.searchParams.set("operation", "searchRetrieve");
  url.searchParams.set("query", gallicaCql(q));
  url.searchParams.set("maximumRecords", String(Math.min(opts.perPage ?? 5, 50)));
  return url.toString();
}

export function gallicaOccurrenceUrl(ark: string, terms: string[], baseUrl = GALLICA_API): string {
  const url = new URL(OCCURRENCE_PATH, baseUrl);
  url.searchParams.set("ark", `${ARK_PREFIX}${ark}`);
  url.searchParams.set("query", terms.slice(0, 3).join(" "));
  return url.toString();
}

export function gallicaPageTextUrl(ark: string, view: number, baseUrl = GALLICA_API): string {
  return new URL(`/texte/brut/gallica/1.0.0/${ARK_PREFIX}${ark}/f${view}.texteBrut`, baseUrl).toString();
}

/** Small extractor for the SRU response: one entry per <oai_dc:dc> block. */
export function parseSruRecords(xml: string): DcFields[] {
  const diagnostic = xml.match(/<diag:message>([\s\S]*?)<\/diag:message>/);
  if (diagnostic) throw new Error(`Gallica SRU error: ${decodeEntities(diagnostic[1]!).trim()}`);
  const records: DcFields[] = [];
  for (const block of xml.matchAll(/<oai_dc:dc\b[^>]*>([\s\S]*?)<\/oai_dc:dc>/g)) {
    const fields: DcFields = {};
    for (const f of block[1]!.matchAll(/<(dc:[a-z]+)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
      (fields[f[1]!] ??= []).push(decodeEntities(f[2]!));
    }
    records.push(fields);
  }
  return records;
}

/** View numbers with hits, in the order Gallica ranks them. "PAG_512" is view f512. */
export function occurrenceViews(xml: string): number[] {
  const views: number[] = [];
  for (const m of xml.matchAll(/<p_id>PAG_(\d+)<\/p_id>/g)) {
    const n = Number(m[1]);
    if (!views.includes(n)) views.push(n);
  }
  return views;
}

export function arkOf(dc: DcFields): string | null {
  for (const id of dc["dc:identifier"] ?? []) {
    const m = id.trim().match(/^https:\/\/gallica\.bnf\.fr\/ark:\/12148\/([a-z0-9]+)$/i);
    if (m) return m[1]!;
  }
  return null;
}

export function gallicaFields(dc: DcFields): FieldValue[] {
  const keys = ["dc:title", "dc:creator", "dc:contributor", "dc:date", "dc:description", "dc:subject", "dc:type", "dc:format", "dc:source", "dc:publisher", "dc:relation"];
  return keys.flatMap((k) => (dc[k] ?? []).flatMap((text, i) => (text.trim() ? [{ path: `${k}[${i}]`, text }] : [])));
}

function dcDate(text: string | undefined): RecordDate | null {
  const t = text?.trim() ?? "";
  if (/^\d{4}$/.test(t)) return t;
  const range = t.match(/^(\d{4})-(\d{4})$/);
  return range && range[1]! <= range[2]! ? { start: range[1]!, end: range[2]! } : null;
}

export function gallicaRights(dc: DcFields): Rights | null {
  const value = dc["dc:rights"]?.find((r) => r.trim());
  if (!value) return null;
  const status = /domaine public|public domain/i.test(value) ? "public_domain" : "unknown";
  return { status, field: "dc:rights[0]", value, note: null };
}

/** Gallica marks documents that have OCR with this description. */
export function hasTextMode(dc: DcFields): boolean {
  return (dc["dc:description"] ?? []).some((d) => d.trim() === "Avec mode texte");
}

export function gallicaToSourceRecord(dc: DcFields, requestUrl: string, retrievedAt: string): SourceRecord | null {
  const ark = arkOf(dc);
  const title = dc["dc:title"]?.[0]?.trim();
  if (!ark || !title) return null;
  const pageUrl = `https://gallica.bnf.fr/${ARK_PREFIX}${ark}`;
  const dateText = dc["dc:date"]?.[0]?.trim() || null;
  const checked = SourceRecord.safeParse({
    id: `gallica:${ark}`,
    source_id: "gallica",
    title,
    creators: (dc["dc:creator"] ?? []).map((c) => c.trim()).filter(Boolean),
    date: dcDate(dateText ?? undefined),
    date_text: dateText,
    // dc:publisher may name a city, but that is the place of publication, not of production.
    place_text: null,
    url: pageUrl,
    doi: null,
    open_access_url: pageUrl,
    image_url: null,
    rights: gallicaRights(dc),
    source_links: [{ source_id: "gallica", external_id: ark, url: pageUrl }],
    raw_metadata: { dc, request_url: requestUrl },
    retrieved_at: retrievedAt,
  });
  if (!checked.success) {
    log.warn("dropping Gallica record that failed validation", { id: ark, issues: checked.error.issues.length });
    return null;
  }
  return checked.data;
}

const ESCAPED_BREAK = /<escape><br\/><\/escape>/g;

export class GallicaAdapter implements SourceAdapter {
  readonly id = "gallica";
  readonly kind = "archival" as const;
  private readonly now: () => Date;

  constructor(private readonly opts: GallicaOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  async search(q: SubQuery): Promise<SourceRecord[]> {
    const url = buildGallicaSearchUrl(q, this.opts);
    const { body } = await this.opts.http.get(url, { expect: "xml" });
    const retrievedAt = this.now().toISOString();
    return parseSruRecords(body)
      .map((dc) => gallicaToSourceRecord(dc, url, retrievedAt))
      .filter((r): r is SourceRecord => r !== null);
  }

  async fetchPassages(rec: SourceRecord, terms: string[]): Promise<Passage[]> {
    const { dc, request_url } = rec.raw_metadata as { dc?: DcFields; request_url?: string };
    const ark = rec.source_links.find((l) => l.source_id === this.id)?.external_id;
    if (!dc || !ark) return [];
    const passages = fieldPassages(rec, gallicaFields(dc), terms, request_url ?? rec.url);
    if (!hasTextMode(dc) || terms.length === 0) return passages;

    const occurrences = await this.opts.http.get(gallicaOccurrenceUrl(ark, terms, this.opts.baseUrl), { expect: "xml" });
    for (const view of occurrenceViews(occurrences.body).slice(0, MAX_VIEWS)) {
      const textUrl = gallicaPageTextUrl(ark, view, this.opts.baseUrl);
      const page = await this.opts.http.get(textUrl, { expect: "text" });
      if (page.status === 204 || page.body.trim() === "") continue;
      const replaced = page.body.includes("<escape><br/></escape>");
      passages.push(
        ...ocrPassages(
          rec,
          {
            text: page.body.replace(ESCAPED_BREAK, "\n"),
            kind: "page",
            where: `view f${view}`,
            idPart: `f${view}`,
            retrievedFrom: textUrl,
            note: replaced ? "<escape><br/></escape> markup replaced with newlines" : undefined,
          },
          terms,
          // Gallica matches terms loosely (accents, stems), so a hit page may not contain them verbatim.
          { maxSpans: 2, openingFallback: true },
        ),
      );
    }
    return passages;
  }
}
