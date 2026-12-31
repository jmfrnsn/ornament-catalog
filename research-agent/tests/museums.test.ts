import { describe, expect, it } from "vitest";
import { ArticAdapter, buildArticSearchUrl } from "../src/adapters/museums/artic.js";
import { ClevelandAdapter, buildClevelandSearchUrl } from "../src/adapters/museums/cleveland.js";
import { fieldPassages, getPath, stripHtml, yearRange } from "../src/adapters/museums/fields.js";
import { MetAdapter, buildMetSearchUrl } from "../src/adapters/museums/met.js";
import type { SourceAdapter } from "../src/adapters/types.js";
import { DEFAULT_HOST_POLICIES } from "../src/http/policies.js";
import { findProvenanceViolations } from "../src/provenance.js";
import { Claim, Passage, SourceRecord, type SubQuery } from "../src/schemas.js";
import { fixtureRoutes, makeClient } from "./helpers/fakes.js";

const NOW = () => new Date("2026-12-31T03:00:00.000Z");
const PAGE = { perPage: 3 };
const SEARCH: SubQuery = {
  id: "sq1",
  text: "Which sixteenth-century grotesque ornament prints survive?",
  route: ["met", "artic", "cleveland"],
  keywords: ["grotesque", "ornament"],
  date_range: { start: "1500", end: "1600" },
};

function setup<T extends SourceAdapter>(dir: string, names: string[], make: (opts: ConstructorParameters<typeof MetAdapter>[0]) => T) {
  const { client, fetch } = makeClient(fixtureRoutes(`tests/fixtures/${dir}`, names));
  return { adapter: make({ http: client, now: NOW, ...PAGE }), fetch };
}

const met = (names: string[]) => setup("met", names, (o) => new MetAdapter(o));
const artic = (names: string[]) => setup("artic", names, (o) => new ArticAdapter(o));
const cleveland = (names: string[]) => setup("cleveland", names, (o) => new ClevelandAdapter(o));

/** The field path a passage quotes, from its locator ("constituents[1].name (role: Artist)"). */
function locatorPath(p: Passage): string {
  return p.locator.value.split(" (")[0]!;
}

/**
 * The milestone 3 gate: every field passage is cut, unchanged, from the field
 * the locator names. HTML fields are compared after the same tag removal the
 * locator declares.
 */
function expectFieldQuotesExact(rec: SourceRecord, passages: Passage[]) {
  const raw = (rec.raw_metadata as { object: unknown }).object;
  expect(passages.length).toBeGreaterThan(0);
  for (const p of passages) {
    expect(p.locator.kind).toBe("field");
    const value = getPath(raw, locatorPath(p));
    expect(typeof value, `${p.id} names a string field`).toBe("string");
    const doc = p.locator.value.includes("HTML tags removed") ? stripHtml(value as string) : (value as string);
    expect(doc.slice(p.char_offsets.start, p.char_offsets.end)).toBe(p.text);
    expect(p.is_ocr).toBe(false);
    expect(p.record_id).toBe(rec.id);
  }
}

describe("museum field helpers", () => {
  it("turns begin and end years into a RecordDate", () => {
    expect(yearRange(1540, 1570)).toEqual({ start: "1540", end: "1570" });
    expect(yearRange(1784, 1784)).toBe("1784");
    expect(yearRange(850, 900)).toEqual({ start: "0850", end: "0900" });
    expect(yearRange(-500, -400)).toBeNull();
    expect(yearRange(1600, 1500)).toBeNull();
    expect(yearRange(null, undefined)).toBeNull();
  });

  it("removes tags and decodes entities without touching other whitespace", () => {
    expect(stripHtml("Turner, <em>Bulletin</em> &amp; notes&#8217;  p.\u00a073")).toBe("Turner, Bulletin & notes\u2019  p.\u00a073");
    expect(stripHtml("a<br/>b")).toBe("a\nb");
  });

  it("reads nested paths", () => {
    expect(getPath({ a: [{ b: "x" }] }, "a[0].b")).toBe("x");
    expect(getPath({ a: [] }, "a[3].b")).toBeUndefined();
  });

  it("quotes short fields whole and cuts long ones around the terms", () => {
    const rec = { id: "met:1" } as SourceRecord;
    const long = `${"Filler sentence about framing. ".repeat(40)}The grotesque border is after Bos. ${"More filler here. ".repeat(20)}`;
    const passages = fieldPassages(rec, [{ path: "title", text: "Grotesque" }, { path: "notes", text: long }], ["Bos"], "https://example.org/x");
    expect(passages[0]!.text).toBe("Grotesque");
    expect(passages[0]!.id).toBe("met:1#field:title");
    const cut = passages.find((p) => p.id.startsWith("met:1#field:notes:"))!;
    expect(cut.text).toContain("after Bos");
    expect(cut.text.length).toBeLessThan(long.length);
    expect(long.slice(cut.char_offsets.start, cut.char_offsets.end)).toBe(cut.text);
  });
});

describe("museum host policies", () => {
  it("covers each museum API at or under its published rate", () => {
    expect(DEFAULT_HOST_POLICIES["collectionapi.metmuseum.org"]!.minIntervalMs).toBeGreaterThanOrEqual(1000 / 80);
    expect(DEFAULT_HOST_POLICIES["api.artic.edu"]!.minIntervalMs).toBeGreaterThanOrEqual(60_000 / 60);
    expect(DEFAULT_HOST_POLICIES["openaccess-api.clevelandart.org"]).toBeDefined();
  });
});

describe("Met adapter", () => {
  it("uses the paginated v1.1 search with year filters", () => {
    const url = new URL(buildMetSearchUrl(SEARCH, PAGE));
    expect(url.pathname).toBe("/public/collection/v1.1/search");
    expect(url.searchParams.get("q")).toBe("grotesque ornament");
    expect(url.searchParams.get("dateBegin")).toBe("1500");
    expect(url.searchParams.get("dateEnd")).toBe("1600");
    expect(url.searchParams.get("limit")).toBe("3");
  });

  it("maps the Cornelis Bos print, keeping the 'After' constituent and the stated date", async () => {
    const { adapter } = met(["object-407171"]);
    const rec = (await adapter.lookup("407171"))!;
    expect(rec.id).toBe("met:407171");
    expect(rec.creators).toEqual(["Anonymous, Italian, 16th century", "After Cornelis Bos"]);
    expect(rec.date_text).toBe("1540 after");
    expect(rec.date).toEqual({ start: "1540", end: "1570" });
    // Empty geography fields: nationality is not a place.
    expect(rec.place_text).toBeNull();
    expect(rec.rights).toMatchObject({ status: "public_domain", field: "isPublicDomain", value: "true" });
    expect(rec.image_url).toMatch(/^https:\/\/images\.metmuseum\.org\//);
    expect(rec.url).toBe("https://www.metmuseum.org/art/collection/search/407171");
  });

  it("quotes record fields exactly, with roles in the locator", async () => {
    const { adapter } = met(["object-407171"]);
    const rec = (await adapter.lookup("407171"))!;
    const passages = await adapter.fetchPassages(rec, ["Bos"]);
    expectFieldQuotesExact(rec, passages);
    const bos = passages.find((p) => p.text === "After Cornelis Bos")!;
    expect(bos.locator.value).toBe("constituents[1].name (role: Artist)");
    expect(passages.find((p) => locatorPath(p) === "artistNationality")?.text).toBe("Italian");
  });

  it("holds field quotes to the same exact-substring rule as any other passage", async () => {
    const { adapter } = met(["object-407171"]);
    const rec = (await adapter.lookup("407171"))!;
    const passages = await adapter.fetchPassages(rec, []);
    const bos = passages.find((p) => p.text === "After Cornelis Bos")!;
    const claim = (text: string) =>
      Claim.parse({
        id: "c1",
        run_id: "7d3f1c2e-8a4b-4c5d-9e6f-0a1b2c3d4e5f",
        statement: "The Met records the design as after Cornelis Bos.",
        passage_ids: [bos.id],
        quotes: [{ passage_id: bos.id, text }],
        confidence: "supported",
        notes: null,
      });
    expect(findProvenanceViolations([claim("After Cornelis Bos")], passages)).toEqual([]);
    expect(findProvenanceViolations([claim("after Cornelis Bos")], passages)[0]?.reason).toBe("quote_not_verbatim");
  });

  it("follows search ids to object records and withholds images that are not public domain", async () => {
    const { adapter, fetch } = met(["search-grotesque-ornament", "object-370982", "object-337560", "object-338721"]);
    const records = await adapter.search(SEARCH);
    expect(records.map((r) => r.id)).toEqual(["met:370982", "met:337560", "met:338721"]);
    const restricted = records.find((r) => r.id === "met:370982")!;
    expect(restricted.rights?.status).toBe("restricted");
    expect(restricted.image_url).toBeNull();
    // The Met's begin/end years can be wider than its display date; both are kept.
    const wide = records.find((r) => r.id === "met:337560")!;
    expect(wide.date_text).toBe("ca. 1545\u201360");
    expect(wide.date).toEqual({ start: "1500", end: "1599" });
    expect(fetch.calls.filter((c) => c.url.includes("/v1/objects/"))).toHaveLength(3);
  });

  it("returns null for unknown or malformed ids", async () => {
    const { adapter } = met([]);
    expect(await adapter.lookup("999999999")).toBeNull();
    expect(await adapter.lookup("../search")).toBeNull();
  });
});

describe("Art Institute of Chicago adapter", () => {
  it("builds an overlap date filter and requests explicit fields", () => {
    const url = new URL(buildArticSearchUrl(SEARCH, PAGE));
    expect(url.pathname).toBe("/api/v1/artworks/search");
    expect(url.searchParams.get("query[bool][filter][0][range][date_end][gte]")).toBe("1500");
    expect(url.searchParams.get("query[bool][filter][1][range][date_start][lte]")).toBe("1600");
    expect(url.searchParams.get("fields")).toContain("place_of_origin");
  });

  it("sends the AIC-User-Agent header AIC asks for", async () => {
    const { adapter, fetch } = artic(["artwork-108932"]);
    await adapter.lookup("108932");
    const call = fetch.calls.find((c) => c.url.includes("/artworks/108932"))!;
    expect(call.headers["AIC-User-Agent"]).toContain("mailto:researcher@example.org");
  });

  it("keeps 'n.d.' as the date text and the stated place of origin", async () => {
    const { adapter } = artic(["artwork-108932"]);
    const rec = (await adapter.lookup("108932"))!;
    expect(rec.id).toBe("artic:108932");
    expect(rec.creators).toEqual(["Paul Flindt"]);
    expect(rec.date_text).toBe("n.d.");
    expect(rec.place_text).toBe("Germany");
    expect(rec.rights).toMatchObject({ status: "public_domain", field: "is_public_domain", value: "true" });
    expect(rec.rights?.note).toMatch(/description.+CC-By/);
    expect(rec.image_url).toBe("https://www.artic.edu/iiif/2/c979223c-580a-70dc-e8cc-f3168f40c079/full/843,/0/default.jpg");
  });

  it("quotes record fields exactly", async () => {
    const { adapter } = artic(["artwork-108932"]);
    const rec = (await adapter.lookup("108932"))!;
    const passages = await adapter.fetchPassages(rec, []);
    expectFieldQuotesExact(rec, passages);
    expect(passages.find((p) => locatorPath(p) === "artist_display")?.text).toBe("Paul Flindt\nGerman, active 1592-1618");
  });

  it("maps search results and quotes their fields exactly", async () => {
    const { adapter } = artic(["search-grotesque-ornament"]);
    const records = await adapter.search(SEARCH);
    expect(records.map((r) => r.id)).toEqual(["artic:268364", "artic:198902", "artic:119245"]);
    for (const rec of records) expectFieldQuotesExact(rec, await adapter.fetchPassages(rec, SEARCH.keywords));
  });
});

describe("Cleveland Museum of Art adapter", () => {
  it("builds the search URL with created_after and created_before", () => {
    const url = new URL(buildClevelandSearchUrl(SEARCH, PAGE));
    expect(url.pathname).toBe("/api/artworks/");
    expect(url.searchParams.get("created_after")).toBe("1500");
    expect(url.searchParams.get("created_before")).toBe("1600");
  });

  it("maps the Mucha ornament by accession number with its CC0 status", async () => {
    const { adapter } = cleveland(["artwork-1992.35"]);
    const rec = (await adapter.lookup("1992.35"))!;
    expect(rec.id).toBe("cleveland:1992.35");
    expect(rec.creators).toEqual(["Alphonse Mucha"]);
    expect(rec.date_text).toBe("1901\u20132");
    expect(rec.date).toEqual({ start: "1901", end: "1902" });
    expect(rec.place_text).toBeNull();
    expect(rec.rights).toEqual({ status: "cc0", field: "share_license_status", value: "CC0", note: null });
    expect(rec.image_url).toMatch(/^https:\/\/openaccess-cdn\.clevelandart\.org\//);
  });

  it("quotes culture as culture and citations with tags removed", async () => {
    const { adapter } = cleveland(["artwork-1992.35"]);
    const rec = (await adapter.lookup("1992.35"))!;
    const passages = await adapter.fetchPassages(rec, []);
    expectFieldQuotesExact(rec, passages);
    expect(passages.find((p) => locatorPath(p) === "culture[0]")?.text).toBe("Czechoslovakia, 20th century");
    const citation = passages.find((p) => locatorPath(p) === "citations[0].citation")!;
    expect(citation.locator.value).toContain("HTML tags removed");
    expect(citation.text).not.toContain("<em>");
  });

  it("quotes inscriptions verbatim, including the museum's bracketed notes", async () => {
    const { adapter } = cleveland(["artwork-1952.291"]);
    const rec = (await adapter.lookup("1952.291"))!;
    const passages = await adapter.fetchPassages(rec, ["Venezia"]);
    expectFieldQuotesExact(rec, passages);
    expect(passages.find((p) => locatorPath(p) === "inscriptions[0].inscription")?.text).toContain("Venezia / Momolo Lea[illegible]ni");
  });

  it("maps search results and quotes their fields exactly", async () => {
    const { adapter } = cleveland(["search-grotesque"]);
    const records = await adapter.search({ ...SEARCH, keywords: ["grotesque"] });
    expect(records).toHaveLength(3);
    for (const rec of records) expectFieldQuotesExact(rec, await adapter.fetchPassages(rec, ["grotesque"]));
  });
});
