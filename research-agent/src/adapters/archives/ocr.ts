// Shared helpers for archives whose text is machine OCR. The OCR is kept
// exactly as the archive serves it, errors included, and every passage is
// flagged so a reader knows spelling and word breaks may be wrong.
import { findTermSpans, type Span } from "../../extract/spans.js";
import { Passage, type SourceRecord } from "../../schemas.js";
import { getPath, type FieldValue } from "../museums/fields.js";

export const OCR_NOTE = "OCR, may contain recognition errors";
const OPENING_CHARS = 1_200;

export interface OcrDocument {
  /** The full text the passages are cut from, as served. */
  text: string;
  kind: "page" | "span";
  /** Human-readable place in the source, e.g. "image 5" or "view f512". */
  where: string;
  /** Stable part of the passage id, e.g. "page:5". */
  idPart: string;
  retrievedFrom: string;
  /** Anything done to the text before cutting, e.g. markup replaced. */
  note?: string;
}

export interface OcrOptions {
  maxSpans?: number;
  /** With no term match, quote the opening of the document instead of nothing. */
  openingFallback?: boolean;
}

export function ocrPassages(rec: SourceRecord, doc: OcrDocument, terms: string[], opts: OcrOptions = {}): Passage[] {
  if (doc.text.trim() === "") return [];
  let spans: Span[] = terms.length > 0 ? findTermSpans(doc.text, terms, { contextSentences: 1, maxSpans: opts.maxSpans ?? 3 }) : [];
  let fallback = false;
  if (spans.length === 0) {
    if (!opts.openingFallback) return [];
    spans = [{ start: 0, end: Math.min(doc.text.length, OPENING_CHARS) }];
    fallback = true;
  }
  return spans
    .map((s) => trimmed(doc.text, s))
    .filter((s) => s.end > s.start)
    .map((s) => {
      const notes = [OCR_NOTE, doc.note, fallback ? "opening of the text; no search term found verbatim" : undefined].filter(Boolean).join("; ");
      return Passage.parse({
        id: `${rec.id}#${doc.idPart}:${s.start}-${s.end}`,
        record_id: rec.id,
        text: doc.text.slice(s.start, s.end),
        locator: { kind: doc.kind, value: `${doc.where}, characters ${s.start}-${s.end} (${notes})` },
        char_offsets: s,
        is_ocr: true,
        retrieved_from: doc.retrievedFrom,
      });
    });
}

function trimmed(text: string, span: Span): Span {
  let { start, end } = span;
  while (start < end && /\s/.test(text[start]!)) start++;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  return { start, end };
}

/** A string or list of strings from loosely typed JSON, as a list. */
export function strings(v: unknown): string[] {
  const list = Array.isArray(v) ? v : [v];
  return list.filter((s): s is string => typeof s === "string" && s.trim() !== "");
}

/** Field passages for a string or list value, with indexed paths like "subject[0]". */
export function listFields(obj: unknown, path: string): FieldValue[] {
  const v = getPath(obj, path);
  if (typeof v === "string") return v.trim() ? [{ path, text: v }] : [];
  if (!Array.isArray(v)) return [];
  return v.flatMap((s, i) => (typeof s === "string" && s.trim() ? [{ path: `${path}[${i}]`, text: s }] : []));
}
