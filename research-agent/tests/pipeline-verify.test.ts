import { describe, expect, it } from "vitest";
import { MetAdapter } from "../src/adapters/museums/met.js";
import { RijksmuseumAdapter } from "../src/adapters/museums/rijksmuseum.js";
import { VamAdapter } from "../src/adapters/museums/vam.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { MockLlm, type LlmRequest } from "../src/llm.js";
import { findProvenanceViolations } from "../src/provenance.js";
import { detectConflicts, dateKey } from "../src/pipeline/conflicts.js";
import { dedupe, type RecordGroup } from "../src/pipeline/dedupe.js";
import { collectPassages, extractClaims, type DraftClaim, type GroupPassages } from "../src/pipeline/extract.js";
import { synthesize } from "../src/pipeline/synthesize.js";
import { checkDraft, locateQuote, placeBasis, verifyClaims } from "../src/pipeline/verify.js";
import type { Claim, Passage, Plan, SourceRecord, SubQuery } from "../src/schemas.js";
import { fixtureRoutes, makeClient } from "./helpers/fakes.js";

const NOW = () => new Date("2026-12-31T03:00:00.000Z");
const RUN = "11111111-1111-4111-8111-111111111111";

async function load(kind: "met" | "vam" | "rijksmuseum", fixture: string, id: string) {
  const http = makeClient(fixtureRoutes(`tests/fixtures/${kind}`, [fixture])).client;
  const adapter = kind === "met" ? new MetAdapter({ http, now: NOW }) : kind === "vam" ? new VamAdapter({ http, now: NOW }) : new RijksmuseumAdapter({ http, now: NOW });
  const record = (await adapter.lookup(id))!;
  const passages = await adapter.fetchPassages(record, ["grotesque"]);
  return { adapter, record, passages, byPath: (path: string) => passages.find((p) => p.locator.value.split(" (")[0] === path)! };
}

const met = () => load("met", "object-407178", "407178");
const vam = () => load("vam", "object-O643988", "O643988");
const rijks = () => load("rijksmuseum", "object-200485262", "200485262");

function draft(record: SourceRecord, p: Passage, over: Partial<DraftClaim> = {}): DraftClaim {
  return {
    record_id: record.id,
    statement: "test claim",
    type: "other",
    subject: "record",
    value: null,
    passage_ids: [p.id],
    quotes: [{ passage_id: p.id, text: p.text }],
    sub_question_ids: ["sq1"],
    ...over,
  };
}

const passageMap = (...lists: Passage[][]) => new Map(lists.flat().map((p) => [p.id, p]));
const allSupported = () => new MockLlm((req) => JSON.stringify({ results: req.user.split("Claim k").slice(1).map((_, i) => ({ id: `k${i + 1}`, verdict: "supported" })) }));

describe("quotes stay verbatim", () => {
  it("locates a quote exactly, or by whitespace only, and never invents one", () => {
    const text = "Lettered in thelower centre of the plate: \r \r 'CB 1548'";
    expect(locateQuote(text, "'CB 1548'")).toBe("'CB 1548'");
    const folded = locateQuote(text, "the plate: 'CB 1548'");
    expect(folded).toBe("the plate: \r \r 'CB 1548'");
    expect(text.includes(folded!)).toBe(true);
    expect(locateQuote(text, "the lower centre")).toBeNull();
    expect(locateQuote(text, "CB 1549")).toBeNull();
  });

  it("drops a claim whose quote is not in its passage", async () => {
    const { record, byPath, passages } = await met();
    const date = byPath("objectDate");
    const r = checkDraft(draft(record, date, { quotes: [{ passage_id: date.id, text: "about 1540" }] }), passageMap(passages));
    expect(r.checked).toBeUndefined();
    expect(r.gap?.kind).toBe("dropped_claim");
  });

  it("only ever returns claims whose quotes are exact substrings of cited passages", async () => {
    const { record, passages, byPath } = await met();
    const real = byPath("objectDate");
    const fake: Passage = { ...real, id: "met:407178#field:invented" };
    const drafts = [
      draft(record, real, { type: "date", value: "1540 after" }),
      draft(record, real, { quotes: [{ passage_id: real.id, text: "1550" }] }),
      draft(record, real, { quotes: [{ passage_id: fake.id, text: "1540 after" }] }),
      draft(record, real, { quotes: [{ passage_id: real.id, text: "1540 after" }, { passage_id: real.id, text: "made in Rome" }] }),
    ];
    const { claims, gaps } = await verifyClaims(allSupported(), drafts, passageMap(passages), RUN);
    expect(findProvenanceViolations(claims, passages)).toEqual([]);
    expect(claims).toHaveLength(2);
    expect(claims[1]!.confidence).toBe("partial");
    expect(gaps.filter((g) => g.kind === "dropped_claim")).toHaveLength(2);
  });
});

describe("place of making", () => {
  it("never accepts a nationality as where something was made", async () => {
    const { record, byPath, passages } = await met();
    const nationality = byPath("artistNationality");
    expect(nationality.text).toBe("Italian");
    expect(placeBasis(nationality)).toBe("nationality");
    expect(placeBasis(byPath("artistDisplayName"))).toBe("nationality");
    const r = checkDraft(draft(record, nationality, { type: "place_made", value: "Italian", statement: "The Met's record says it was made in Italy." }), passageMap(passages));
    expect(r.checked).toBeUndefined();
    expect(r.gap).toMatchObject({ kind: "unsupported_field" });
    expect(r.gap!.message).toMatch(/nationality/);
  });

  it("never accepts a depicted place, such as a title naming a site", async () => {
    const { record, byPath, passages } = await met();
    const title = { ...byPath("title"), text: "Villa of Agostino Chigi (La Farnesina), Rome, north façade" };
    expect(placeBasis(title)).toBe("depicted");
    const r = checkDraft(draft(record, title, { type: "place_made", value: "Rome" }), passageMap(passages, [title]));
    expect(r.gap?.message).toMatch(/depicted/);
  });

  it("reads a V&A place with association Published as a place of publication", async () => {
    const { record, passages } = await vam();
    const place = passages.find((p) => p.locator.value.startsWith("placesOfOrigin[0].place.text"))!;
    expect(place.locator.value).toContain("association: Published");
    const r = checkDraft(draft(record, place, { type: "place_made", value: "Antwerp" }), passageMap(passages));
    expect(r.checked!.draft.type).toBe("place_published");
    expect(r.checked!.notes.join()).toMatch(/publication/);
  });

  it("accepts a place the record states for production", async () => {
    const { record, passages } = await rijks();
    const produced = passages.find((p) => p.text.startsWith("printmaker: Hans Sebald Beham"))!;
    const r = checkDraft(draft(record, produced, { type: "place_made", value: "Germany" }), passageMap(passages));
    expect(r.checked!.draft.type).toBe("place_made");
  });
});

describe("verification", () => {
  it("keeps values only when quoted, and caps OCR-only claims at partial", async () => {
    const { record, byPath, passages } = await met();
    const date = byPath("objectDate");
    const r = checkDraft(draft(record, date, { type: "date", value: "1545" }), passageMap(passages));
    expect(r.checked!.draft.value).toBeNull();
    const ocr = { ...date, id: "x#ocr", is_ocr: true };
    const o = checkDraft(draft(record, ocr, { type: "date", value: "1540" }), passageMap([ocr]));
    expect(o.checked!.confidence).toBe("partial");
  });

  it("drops what the verifier calls unsupported and downgrades partial", async () => {
    const { record, byPath, passages } = await met();
    const drafts = [draft(record, byPath("objectDate")), draft(record, byPath("medium")), draft(record, byPath("title"))];
    const llm = new MockLlm(() =>
      JSON.stringify({ results: [{ id: "k1", verdict: "supported" }, { id: "k2", verdict: "unsupported", reason: "not stated" }, { id: "k3", verdict: "partial", reason: "adds a date" }] }),
    );
    const { claims, gaps } = await verifyClaims(llm, drafts, passageMap(passages), RUN);
    expect(claims.map((c) => c.confidence)).toEqual(["supported", "partial"]);
    expect(gaps.some((g) => g.message.includes("not stated"))).toBe(true);
  });

  it("shows the verifier only the passages each claim cites", async () => {
    const { record, byPath, passages } = await met();
    const llm = allSupported();
    await verifyClaims(llm, [draft(record, byPath("objectDate"))], passageMap(passages), RUN);
    expect(llm.calls[0]!.user).toContain("1540 after");
    expect(llm.calls[0]!.user).not.toContain("Pen and black ink");
  });

  it("leaves claims at partial when the verifier reply is unreadable", async () => {
    const { record, byPath, passages } = await met();
    const { claims } = await verifyClaims(new MockLlm(() => "no"), [draft(record, byPath("objectDate"))], passageMap(passages), RUN);
    expect(claims[0]!.confidence).toBe("partial");
  });
});

describe("extraction", () => {
  const sq: SubQuery = { id: "sq1", text: "When was it made?", route: ["met"], keywords: ["Grotesque"] };

  async function item(): Promise<GroupPassages> {
    const { record, passages } = await met();
    const group: RecordGroup = { record, members: [record], sub_question_ids: ["sq1"] };
    return { group, passages, subQuestions: [sq] };
  }

  it("maps passage labels to stored passage ids", async () => {
    const it0 = await item();
    const label = `P${it0.passages.findIndex((p) => p.text === "1540 after") + 1}`;
    const llm = new MockLlm(() => JSON.stringify({ claims: [{ statement: "The Met dates it \"1540 after\".", type: "date", subject: "record", value: "1540 after", sub_questions: ["sq1"], quotes: [{ passage: label, text: "1540 after" }] }] }));
    const { drafts } = await extractClaims(llm, it0);
    expect(drafts[0]!.passage_ids).toEqual(["met:407178#field:objectDate"]);
    expect(llm.calls[0]!.user).toContain("Sub-questions:\n- sq1");
  });

  it("retries once on invalid output, then reports a gap instead of claims", async () => {
    const llm = new MockLlm(() => JSON.stringify({ claims: [{ statement: "x", type: "date", subject: "record", sub_questions: ["sq1"], quotes: [{ passage: "P99", text: "x" }] }] }));
    const { drafts, gaps } = await extractClaims(llm, await item());
    expect(llm.calls).toHaveLength(2);
    expect(drafts).toEqual([]);
    expect(gaps[0]!.kind).toBe("dropped_claim");
  });

  it("reads the seed first and skips records that never mention the search terms", async () => {
    const m = await met();
    const v = await vam();
    const reg = new AdapterRegistry([m.adapter, v.adapter]);
    const plan: Plan = { question: "q", mode: "catalog_source", seed: { source_id: "met", external_id: "407178" }, sub_questions: [sq, { ...sq, id: "sq2", keywords: ["Pergola"] }, { ...sq, id: "sq3", keywords: ["zzzz"] }] };
    const groups = dedupe([{ record: v.record, sub_question_ids: ["sq3"] }, { record: m.record, sub_question_ids: [] }], reg);
    const { items, skipped } = await collectPassages(groups, plan, reg, { maxRecords: 10, maxPassagesPerRecord: 40, seedRecordId: m.record.id });
    expect(items.map((i) => i.group.record.id)).toEqual(["met:407178"]);
    expect(items[0]!.subQuestions).toHaveLength(3);
    expect(skipped).toBe(1);
  });
});

describe("conflicts", () => {
  function claim(id: string, record_id: string, type: Claim["type"], value: string, subject = "record"): Claim {
    return { id, run_id: RUN, statement: `${record_id} says ${value}`, passage_ids: [`${record_id}#p`], quotes: [{ passage_id: `${record_id}#p`, text: value }], confidence: "supported", notes: null, record_id, type, subject, value, sub_question_ids: ["sq1"] };
  }
  const records = new Map([
    ["met:1", { id: "met:1", source_id: "met", title: "Grotesque" }],
    ["rijksmuseum:RP-1", { id: "rijksmuseum:RP-1", source_id: "rijksmuseum", title: "Fries" }],
  ] as Array<[string, SourceRecord]>);
  const link = [{ id: "r1", kind: "related_impression" as const, record_ids: ["met:1", "rijksmuseum:RP-1"] as [string, string], basis: ["maker" as const], evidence: [] }];

  it("compares dates by meaning, ignoring approximation words but not open ends", () => {
    expect(dateKey("ca. 1540")).toBe(dateKey("1540"));
    expect(dateKey("1540 after")).not.toBe(dateKey("1540"));
    expect(dateKey("1510 - 1550")).toBe("1510..1550");
    expect(dateKey("16th century")).toBe("1500..1599");
  });

  it("reports two impressions dated differently, with both values verbatim", () => {
    const conflicts = detectConflicts([claim("c1", "met:1", "date", "1540 after"), claim("c2", "rijksmuseum:RP-1", "date", "1510 - 1550")], records, link, RUN);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ dimension: "date", claim_ids: ["c1", "c2"] });
    expect(conflicts[0]!.description).toContain('"1540 after" (met, "Grotesque")');
    expect(conflicts[0]!.description).toContain('"1510 - 1550" (rijksmuseum, "Fries")');
  });

  it("does not compare records that are not linked as the same design", () => {
    expect(detectConflicts([claim("c1", "met:1", "date", "1540 after"), claim("c2", "rijksmuseum:RP-1", "date", "1510 - 1550")], records, [], RUN)).toEqual([]);
  });

  it("reports design-source disagreements as basis and place ones as place", () => {
    const c = detectConflicts(
      [
        claim("c1", "met:1", "design_source", "After Cornelis Massys"),
        claim("c2", "rijksmuseum:RP-1", "design_source", "after design by Hans Sebald Beham"),
        claim("c3", "met:1", "place_made", "Antwerp", "Cornelis Bos"),
        claim("c4", "rijksmuseum:RP-1", "place_made", "Germany", "Cornelis Bos"),
        claim("c5", "met:1", "maker", "Sebald Beham", "print"),
        claim("c6", "rijksmuseum:RP-1", "maker", "Hans Sebald Beham", "print"),
      ],
      records,
      link,
      RUN,
    );
    expect(c.map((x) => x.dimension)).toEqual(["basis", "place"]);
  });
});

describe("synthesis", () => {
  const sq: SubQuery = { id: "sq1", text: "When was it made?", route: ["met"], keywords: ["x"] };
  const plan: Plan = { question: "q", mode: "question", sub_questions: [sq, { ...sq, id: "sq2" }, { ...sq, id: "sq3" }] };

  async function claims() {
    const { record, byPath, passages } = await met();
    const v = await vam();
    const { claims } = await verifyClaims(
      allSupported(),
      [draft(record, byPath("objectDate"), { statement: 'The Met dates it "1540 after".' }), draft(v.record, v.passages.find((p) => p.text === "1550")!, { statement: 'The V&A gives "1550" as the publication date.' })],
      passageMap(passages, v.passages),
      RUN,
    );
    return { claims, passages: passageMap(passages, v.passages) };
  }

  it("sends only cited passages and reports thin evidence", async () => {
    const { claims: cs, passages } = await claims();
    const llm = new MockLlm(() => JSON.stringify({ lines: [{ text: "The Met and the V&A give different dates.", claims: ["c1", "c2"] }], disagreements: [] }));
    const out = await synthesize(llm, plan, cs, passages, RUN);
    expect(out.findings).toEqual([{ sub_question_id: "sq1", text: "The Met and the V&A give different dates.", claim_ids: ["c1", "c2"] }]);
    expect(llm.calls[0]!.user).not.toContain("Pen and black ink");
    expect(llm.calls[0]!.user).not.toContain("Engraving on paper");
    expect(out.gaps.map((g) => g.sub_question_id)).toEqual(["sq2", "sq3"]);
  });

  it("rejects summary lines with numbers the claims do not contain", async () => {
    const { claims: cs, passages } = await claims();
    const replies = [
      JSON.stringify({ lines: [{ text: "Both date it to 1545.", claims: ["c1", "c2"] }] }),
      JSON.stringify({ lines: [{ text: "The Met gives 1540 after; the V&A gives 1550.", claims: ["c1", "c2"] }], disagreements: [{ claims: ["c1", "c2"], description: "They read the inscription differently." }] }),
    ];
    const llm = new MockLlm((_req: LlmRequest) => replies.shift()!);
    const out = await synthesize(llm, plan, cs, passages, RUN);
    expect(llm.calls).toHaveLength(2);
    expect(out.findings[0]!.text).toContain("1550");
    expect(out.conflicts[0]).toMatchObject({ dimension: "interpretation", claim_ids: ["c1", "c2"] });
  });
});
