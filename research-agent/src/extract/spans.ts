// Picks relevant spans out of a document as character offsets. Callers cut
// passages with text.slice(start, end), so passage text is always an exact
// substring of the document and offsets always line up.

export interface Span {
  start: number;
  end: number;
}

export interface SpanOptions {
  /** Sentences of context kept on each side of a matching sentence. */
  contextSentences?: number;
  maxSpans?: number;
  /** Windows longer than this are cut down around the match (OCR text often has no sentence breaks). */
  maxChars?: number;
}

const DEFAULTS: Required<SpanOptions> = { contextSentences: 1, maxSpans: 3, maxChars: 1_200 };

/** Prefix match at a word start, case-insensitive; multiword terms tolerate any whitespace. */
export function termPattern(term: string): RegExp | undefined {
  const words = term.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return undefined;
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped.join("\\s+")}`, "giu");
}

export function sentenceSpans(text: string): Span[] {
  const spans: Span[] = [];
  const boundary = /[.!?]["'\u201d\u2019)]*\s+/g;
  let start = 0;
  for (const m of text.matchAll(boundary)) {
    const end = m.index + m[0].trimEnd().length;
    if (end > start) spans.push({ start, end });
    start = m.index + m[0].length;
  }
  if (start < text.length) spans.push({ start, end: text.length });
  return spans.map((s) => trimSpan(text, s)).filter((s) => s.end > s.start);
}

interface Hit extends Span {
  terms: Set<number>;
}

export function findTermSpans(text: string, terms: string[], options: SpanOptions = {}): Span[] {
  const opts = { ...DEFAULTS, ...options };
  const patterns = terms.map(termPattern);
  const sentences = sentenceSpans(text);
  const hits: Hit[] = [];

  sentences.forEach((sentence, i) => {
    const body = text.slice(sentence.start, sentence.end);
    const matched = new Set<number>();
    let firstMatch: Span | undefined;
    patterns.forEach((p, t) => {
      if (!p) return;
      p.lastIndex = 0;
      const m = p.exec(body);
      if (m) {
        matched.add(t);
        const at = { start: sentence.start + m.index, end: sentence.start + m.index + m[0].length };
        if (!firstMatch || at.start < firstMatch.start) firstMatch = at;
      }
    });
    if (!firstMatch) return;

    const from = sentences[Math.max(0, i - opts.contextSentences)]!;
    const to = sentences[Math.min(sentences.length - 1, i + opts.contextSentences)]!;
    let span: Span = { start: from.start, end: to.end };
    if (span.end - span.start > opts.maxChars) span = windowAround(text, firstMatch, opts.maxChars);
    hits.push({ ...span, terms: matched });
  });

  const merged = mergeOverlapping(hits).filter((h) => h.end - h.start <= opts.maxChars * 2);
  return merged
    .sort((a, b) => b.terms.size - a.terms.size || a.start - b.start)
    .slice(0, opts.maxSpans)
    .sort((a, b) => a.start - b.start)
    .map(({ start, end }) => ({ start, end }));
}

function mergeOverlapping(hits: Hit[]): Hit[] {
  const sorted = [...hits].sort((a, b) => a.start - b.start);
  const out: Hit[] = [];
  for (const h of sorted) {
    const last = out[out.length - 1];
    if (last && h.start <= last.end) {
      last.end = Math.max(last.end, h.end);
      for (const t of h.terms) last.terms.add(t);
    } else {
      out.push({ ...h, terms: new Set(h.terms) });
    }
  }
  return out;
}

/** A window of about maxChars centered on the match, snapped outward to whitespace. */
function windowAround(text: string, match: Span, maxChars: number): Span {
  const pad = Math.max(0, Math.floor((maxChars - (match.end - match.start)) / 2));
  let start = Math.max(0, match.start - pad);
  let end = Math.min(text.length, match.end + pad);
  while (start > 0 && !/\s/.test(text[start - 1]!) && match.start - start < pad + 40) start--;
  while (end < text.length && !/\s/.test(text[end]!) && end - match.end < pad + 40) end++;
  return trimSpan(text, { start, end });
}

function trimSpan(text: string, span: Span): Span {
  let { start, end } = span;
  while (start < end && /\s/.test(text[start]!)) start++;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  return { start, end };
}
