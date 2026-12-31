import { describe, expect, it } from "vitest";
import { findTermSpans, sentenceSpans, termPattern } from "../src/extract/spans.js";

const doc =
  "Early cinema drew crowds. Critics in the press worried that nickelodeon audiences were unruly. " +
  "Others praised the films. Reformers wanted censorship boards. The trade press disagreed with them.";

describe("span selection", () => {
  it("splits sentences without losing offsets", () => {
    for (const s of sentenceSpans(doc)) {
      const text = doc.slice(s.start, s.end);
      expect(text).toBe(text.trim());
      expect(doc.includes(text)).toBe(true);
    }
    expect(sentenceSpans(doc)).toHaveLength(5);
  });

  it("matches word starts case-insensitively and tolerates odd whitespace", () => {
    expect(termPattern("audience")!.test("Nickelodeon AUDIENCES")).toBe(true);
    expect(termPattern("silent film")!.test("silent\n  films")).toBe(true);
    expect(termPattern("film")!.test("microfilm")).toBe(false);
  });

  it("returns spans that slice to exact document text, with context", () => {
    const spans = findTermSpans(doc, ["audience"], { contextSentences: 1 });
    expect(spans).toHaveLength(1);
    const text = doc.slice(spans[0]!.start, spans[0]!.end);
    expect(text).toBe("Early cinema drew crowds. Critics in the press worried that nickelodeon audiences were unruly. Others praised the films.");
  });

  it("merges overlapping windows and ranks by distinct terms", () => {
    const spans = findTermSpans(doc, ["press", "censorship"], { contextSentences: 0, maxSpans: 1 });
    expect(spans).toHaveLength(1);
  });

  it("cuts long unpunctuated OCR text into a window around the match", () => {
    const ocr = `${"lorem ipsum ".repeat(300)}the audience hissed the villain ${"dolor sit ".repeat(300)}`;
    const [span] = findTermSpans(ocr, ["hissed"], { maxChars: 200 });
    const text = ocr.slice(span!.start, span!.end);
    expect(text).toContain("audience hissed the villain");
    expect(text.length).toBeLessThanOrEqual(300);
    expect(ocr.includes(text)).toBe(true);
  });

  it("returns nothing when no term matches", () => {
    expect(findTermSpans(doc, ["zeppelin"])).toEqual([]);
  });
});
