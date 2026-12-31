import { describe, expect, it } from "vitest";
import { Claim, Passage, Run, SourceRecord } from "../src/schemas.js";

const RUN_ID = "7d3f1c2e-8a4b-4c5d-9e6f-0a1b2c3d4e5f";

export const record = {
  id: "openalex:W2001",
  source_id: "openalex",
  title: "Silent film audiences",
  creators: ["A. Historian"],
  date: "1994",
  date_text: "1994",
  place_text: null,
  url: "https://openalex.org/W2001",
  doi: "10.1000/xyz123",
  open_access_url: null,
  image_url: null,
  rights: null,
  source_links: [{ source_id: "openalex", external_id: "W2001", url: "https://openalex.org/W2001" }],
  raw_metadata: {},
  retrieved_at: "2026-12-30T12:00:00.000Z",
};

describe("SourceRecord", () => {
  it("accepts exact dates and uncertain ranges", () => {
    expect(SourceRecord.parse(record).date).toBe("1994");
    expect(SourceRecord.parse({ ...record, date: { start: "1910", end: "1919" } }).date).toEqual({ start: "1910", end: "1919" });
  });

  it("rejects malformed dates, reversed ranges, and prefixed or uppercase DOIs", () => {
    expect(() => SourceRecord.parse({ ...record, date: "May 1910" })).toThrow();
    expect(() => SourceRecord.parse({ ...record, date: { start: "1920", end: "1910" } })).toThrow();
    expect(() => SourceRecord.parse({ ...record, doi: "https://doi.org/10.1000/xyz" })).toThrow();
    expect(() => SourceRecord.parse({ ...record, doi: "10.1000/XYZ" })).toThrow();
  });

  it("keeps museum rights as stated and rejects unknown statuses", () => {
    const rights = { status: "cc0", field: "share_license_status", value: "CC0", note: null };
    expect(SourceRecord.parse({ ...record, rights }).rights).toEqual(rights);
    expect(() => SourceRecord.parse({ ...record, rights: { ...rights, status: "open" } })).toThrow();
    expect(() => SourceRecord.parse({ ...record, rights: { ...rights, value: "" } })).toThrow();
  });

  it("requires at least one source link", () => {
    expect(() => SourceRecord.parse({ ...record, source_links: [] })).toThrow();
  });
});

describe("Passage", () => {
  const text = "The audience hissed the villain.";
  const passage = {
    id: "p1",
    record_id: "loc-chronam:sn1",
    text,
    locator: { kind: "ocr_region", value: "page 3" },
    char_offsets: { start: 100, end: 100 + text.length },
    is_ocr: true,
    retrieved_from: "https://www.loc.gov/resource/sn1/",
  };

  it("accepts a field locator naming the quoted record field", () => {
    const field = { ...passage, text: "1540 after", locator: { kind: "field", value: "objectDate" }, char_offsets: { start: 0, end: 10 }, is_ocr: false };
    expect(Passage.parse(field).locator).toEqual({ kind: "field", value: "objectDate" });
    expect(() => Passage.parse({ ...field, locator: { kind: "field", value: "" } })).toThrow();
    expect(() => Passage.parse({ ...field, locator: { kind: "column", value: "objectDate" } })).toThrow();
  });

  it("requires offsets that span exactly the verbatim text", () => {
    expect(Passage.parse(passage).is_ocr).toBe(true);
    expect(() => Passage.parse({ ...passage, char_offsets: { start: 100, end: 101 } })).toThrow(/text length/);
  });
});

describe("Claim", () => {
  const claim = {
    id: "c1",
    run_id: RUN_ID,
    statement: "Audiences reacted aloud.",
    passage_ids: ["p1"],
    quotes: [{ passage_id: "p1", text: "hissed the villain" }],
    confidence: "supported",
    notes: null,
  };

  it("requires each quote to come from a cited passage", () => {
    expect(Claim.parse(claim).id).toBe("c1");
    expect(() => Claim.parse({ ...claim, quotes: [{ passage_id: "p2", text: "x" }] })).toThrow(/cited passage/);
  });

  it("requires at least one citation", () => {
    expect(() => Claim.parse({ ...claim, passage_ids: [], quotes: [] })).toThrow();
  });
});

describe("Run", () => {
  it("requires 3 to 8 sub-questions", () => {
    const sq = (id: string) => ({ id, text: "q", route: ["openalex"], keywords: ["film"] });
    const run = { id: RUN_ID, question: "Q?", created_at: "2026-12-30T12:00:00.000Z", config: {} };
    expect(() => Run.parse({ ...run, sub_questions: [sq("a"), sq("b")] })).toThrow();
    expect(Run.parse({ ...run, sub_questions: [sq("a"), sq("b"), sq("c")] }).sub_questions).toHaveLength(3);
  });
});
