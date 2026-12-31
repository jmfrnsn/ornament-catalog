import { describe, expect, it } from "vitest";
import { assertProvenance, findProvenanceViolations } from "../src/provenance.js";
import type { Claim, Passage } from "../src/schemas.js";

const RUN_ID = "7d3f1c2e-8a4b-4c5d-9e6f-0a1b2c3d4e5f";

// OCR text kept exactly as printed, including the machine error "tbe".
const ocrText = "The audience at tbe Bijou  hissed the villain and cheered the hero.";
const passages: Passage[] = [
  {
    id: "p1",
    record_id: "loc-chronam:sn1",
    text: ocrText,
    locator: { kind: "ocr_region", value: "page 3" },
    char_offsets: { start: 0, end: ocrText.length },
    is_ocr: true,
    retrieved_from: "https://www.loc.gov/resource/sn1/",
  },
];

const claimWith = (quote: string, passageId = "p1", cited = ["p1"]): Claim => ({
  id: "c1",
  run_id: RUN_ID,
  statement: "Audiences reacted aloud.",
  passage_ids: cited,
  quotes: [{ passage_id: passageId, text: quote }],
  confidence: "supported",
  notes: null,
});

describe("quotes must be exact substrings of stored passage text", () => {
  it("accepts an exact substring, OCR errors and double spaces included", () => {
    expect(findProvenanceViolations([claimWith("at tbe Bijou  hissed the villain")], passages)).toEqual([]);
  });

  it("rejects a silently corrected OCR quote", () => {
    const v = findProvenanceViolations([claimWith("at the Bijou hissed the villain")], passages);
    expect(v.map((x) => x.reason)).toEqual(["quote_not_verbatim"]);
  });

  it("rejects case changes, paraphrase, and smart-quote substitutions", () => {
    for (const q of ["the audience at tbe", "booed the villain", "cheered the hero\u201d"]) {
      expect(findProvenanceViolations([claimWith(q)], passages)[0]?.reason).toBe("quote_not_verbatim");
    }
  });

  it("rejects quotes from unknown passages and citations to passages that do not exist", () => {
    const v = findProvenanceViolations([claimWith("hissed", "p9", ["p9"])], passages);
    expect(v.every((x) => x.reason === "passage_not_found")).toBe(true);
  });

  it("assertProvenance throws on any violation", () => {
    expect(() => assertProvenance([claimWith("invented words")], passages)).toThrow(/Provenance check failed/);
    expect(() => assertProvenance([claimWith("hissed the villain")], passages)).not.toThrow();
  });
});
