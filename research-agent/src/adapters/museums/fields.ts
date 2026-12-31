// Shared helpers for museum adapters. A museum record is structured data, so
// each named field becomes its own passage and quotes stay exact substrings
// of what the museum published.
import { findTermSpans, type Span } from "../../extract/spans.js";
import type { HttpClient } from "../../http/client.js";
import { Passage, type RecordDate, type SourceRecord } from "../../schemas.js";

export interface MuseumOptions {
  http: HttpClient;
  perPage?: number;
  baseUrl?: string;
  now?: () => Date;
}

export interface FieldValue {
  /** Path into the raw record, e.g. "objectDate" or "constituents[1].name". */
  path: string;
  text: string;
  /** The museum's value contains markup. Tags are removed and the locator says so. */
  html?: boolean;
  /** Extra locator context taken verbatim from the record, e.g. a constituent's role. */
  context?: string;
}

/** Fields longer than this are cut to the spans that mention the search terms. */
export const LONG_FIELD_CHARS = 800;
const OPENING_CHARS = 1_200;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/** Removes tags and decodes entities. Whitespace is left as published. */
export function stripHtml(html: string): string {
  return decodeEntities(html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""));
}

/** Decodes named and numeric character references, as in XML text content. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** The text a passage for this field is cut from. */
export function fieldDocument(field: FieldValue): string {
  return field.html ? stripHtml(field.text) : field.text;
}

/** Reads "a.b[2].c" from a parsed JSON object. */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.match(/[^.[\]]+/g) ?? []) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Non-empty string field, or nothing. Keeps the value exactly as published. */
export function textField(obj: Record<string, unknown>, path: string, extra: Omit<FieldValue, "path" | "text"> = {}): FieldValue[] {
  const v = getPath(obj, path);
  return typeof v === "string" && v.trim() !== "" ? [{ path, text: v, ...extra }] : [];
}

export function fieldPassages(rec: SourceRecord, fields: FieldValue[], terms: string[], retrievedFrom: string): Passage[] {
  const passages: Passage[] = [];
  for (const field of fields) {
    const doc = fieldDocument(field);
    if (doc.trim() === "") continue;
    const whole = doc.length <= LONG_FIELD_CHARS;
    for (const span of whole ? [{ start: 0, end: doc.length }] : longFieldSpans(doc, terms)) {
      const suffix = whole ? "" : `:${span.start}-${span.end}`;
      const notes = [field.context, field.html ? "HTML tags removed" : undefined].filter(Boolean).join("; ");
      passages.push(
        Passage.parse({
          id: `${rec.id}#field:${field.path}${suffix}`,
          record_id: rec.id,
          text: doc.slice(span.start, span.end),
          locator: { kind: "field", value: notes ? `${field.path} (${notes})` : field.path },
          char_offsets: span,
          is_ocr: false,
          retrieved_from: retrievedFrom,
        }),
      );
    }
  }
  return passages;
}

function longFieldSpans(doc: string, terms: string[]): Span[] {
  const spans = terms.length > 0 ? findTermSpans(doc, terms, { contextSentences: 1, maxSpans: 2 }) : [];
  return spans.length > 0 ? spans : [{ start: 0, end: Math.min(doc.length, OPENING_CHARS) }];
}

function isoYear(y: number): string | null {
  return Number.isInteger(y) && y >= 0 && y <= 9999 ? String(y).padStart(4, "0") : null;
}

/** Museum begin/end years as a RecordDate. BCE years and reversed ranges give null. */
export function yearRange(begin: unknown, end: unknown): RecordDate | null {
  const b = typeof begin === "number" ? isoYear(begin) : null;
  const e = typeof end === "number" ? isoYear(end) : null;
  if (b && e) {
    if (b > e) return null;
    return b === e ? b : { start: b, end: e };
  }
  return b ?? e ?? null;
}

/** First four digits of an ISO partial date, as the museum APIs take plain years. */
export function yearOf(isoDate: string): number {
  return Number(isoDate.slice(0, 4));
}
