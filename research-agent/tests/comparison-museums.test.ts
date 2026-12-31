import { describe, expect, it } from "vitest";
import { ArticAdapter } from "../src/adapters/museums/artic.js";
import { getPath, stripHtml } from "../src/adapters/museums/fields.js";
import { MetAdapter } from "../src/adapters/museums/met.js";
import { RijksmuseumAdapter, buildRijksSearchUrls } from "../src/adapters/museums/rijksmuseum.js";
import { VamAdapter, buildVamSearchUrl } from "../src/adapters/museums/vam.js";
import type { SourceAdapter } from "../src/adapters/types.js";
import { cacheTtl } from "../src/http/client.js";
import { DEFAULT_HOST_POLICIES, FALLBACK_POLICY } from "../src/http/policies.js";
import { catalogueCitations, relateImpressions, sameMaker, titlesShareWord } from "../src/related.js";
import { Passage, SourceRecord, SubQuery } from "../src/schemas.js";
import { fixtureRoutes, makeClient } from "./helpers/fakes.js";

const NOW = () => new Date("2026-12-31T03:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function setup<T extends SourceAdapter>(dir: string, names: string[], make: (opts: ConstructorParameters<typeof VamAdapter>[0]) => T) {
  const { client, fetch } = makeClient(fixtureRoutes(`tests/fixtures/${dir}`, names));
  return { adapter: make({ http: client, now: NOW, perPage: 3 }), fetch };
}

const vam = (names: string[]) => setup("vam", names, (o) => new VamAdapter(o));
const rijks = (names: string[]) => setup("rijksmuseum", names, (o) => new RijksmuseumAdapter(o));

function locatorPath(p: Passage): string {
  return p.locator.value.split(" (")[0]!;
}

/** Each passage is cut, unchanged, from the field its locator names. */
function expectFieldQuotesExact(rec: SourceRecord, passages: Passage[]) {
  const raw = (rec.raw_metadata as { object: unknown }).object;
  expect(passages.length).toBeGreaterThan(0);
  for (const p of passages) {
    const value = getPath(raw, locatorPath(p));
    expect(typeof value, `${p.id} names a string field`).toBe("string");
    const doc = p.locator.value.includes("HTML tags removed") ? stripHtml(value as string) : (value as string);
    expect(doc.slice(p.char_offsets.start, p.char_offsets.end)).toBe(p.text);
    expect(p.is_ocr).toBe(false);
  }
}

describe("per-host cache cap", () => {
  it("keeps V&A responses for at most four weeks, as its terms require", () => {
    const policy = DEFAULT_HOST_POLICIES["api.vam.ac.uk"]!;
    expect(policy.minIntervalMs).toBeGreaterThanOrEqual(1_000);
    expect(policy.maxCacheTtlMs).toBe(28 * DAY);
    expect(cacheTtl(90 * DAY, policy)).toBe(28 * DAY);
    expect(cacheTtl(DAY, policy)).toBe(DAY);
    expect(cacheTtl(90 * DAY, FALLBACK_POLICY)).toBe(90 * DAY);
  });

  it("refetches a V&A response older than the cap even when the caller asks for longer", async () => {
    const vamUrl = "https://api.vam.ac.uk/v2/museumobject/O1";
    const otherUrl = "https://api.artic.edu/api/v1/artworks/1";
    const robots = { status: 404, body: "" };
    const { client, clock, fetch } = makeClient({
      [vamUrl]: { body: "{}" },
      [otherUrl]: { body: "{}" },
      "https://api.vam.ac.uk/robots.txt": robots,
      "https://api.artic.edu/robots.txt": robots,
    });
    const count = (url: string) => fetch.calls.filter((c) => c.url === url).length;
    await client.get(vamUrl, { ttlMs: 90 * DAY });
    await client.get(otherUrl, { ttlMs: 90 * DAY });
    clock.t += 29 * DAY;
    await client.get(vamUrl, { ttlMs: 90 * DAY });
    await client.get(otherUrl, { ttlMs: 90 * DAY });
    expect(count(vamUrl)).toBe(2);
    expect(count(otherUrl)).toBe(1);
  });
});

describe("V&A adapter", () => {
  it("builds a search with year filters", () => {
    const url = new URL(buildVamSearchUrl({ keywords: ["grotesque", "ornament"], date_range: { start: "1500", end: "1600" } }, { perPage: 3 }));
    expect(url.pathname).toBe("/v2/objects/search");
    expect(url.searchParams.get("q")).toBe("grotesque ornament");
    expect(url.searchParams.get("year_made_from")).toBe("1500");
    expect(url.searchParams.get("year_made_to")).toBe("1600");
    expect(url.searchParams.get("page_size")).toBe("3");
  });

  it("maps the Cornelis Bos panel and marks its image as restricted", async () => {
    const { adapter } = vam(["object-O643988"]);
    const rec = (await adapter.lookup("O643988"))!;
    expect(rec.id).toBe("vam:O643988");
    expect(rec.creators).toEqual(["Cornelis Bos"]);
    expect(rec.date).toBe("1550");
    expect(rec.date_text).toBe("1550");
    expect(rec.place_text).toBe("Antwerp");
    expect(rec.url).toBe("https://collections.vam.ac.uk/item/O643988/");
    expect(rec.rights).toMatchObject({ status: "restricted", value: "© Victoria and Albert Museum, London" });
    expect(rec.image_url).toBeNull();
  });

  it("quotes fields exactly, keeping the place's 'Published' association and the 1548 inscription", async () => {
    const { adapter } = vam(["object-O643988"]);
    const rec = (await adapter.lookup("O643988"))!;
    const passages = await adapter.fetchPassages(rec, ["Bos"]);
    expectFieldQuotesExact(rec, passages);
    const place = passages.find((p) => p.text === "Antwerp")!;
    expect(place.locator.value).toBe("placesOfOrigin[0].place.text (association: Published)");
    // The record dates the print 1550 but quotes a plate lettered 1548: both stay quotable.
    expect(passages.find((p) => locatorPath(p) === "productionDates[0].date.text")?.text).toBe("1550");
    expect(passages.find((p) => locatorPath(p) === "marksAndInscriptions[0].content")?.text).toContain("'CB 1548'");
    const biblio = passages.find((p) => locatorPath(p) === "bibliographicReferences[0].free")!;
    expect(biblio.locator.value).toContain("HTML tags removed");
    expect(biblio.text).toContain("Cornelis Bos: A Study of the Origins of the Netherland Grotesque");
  });

  it("fetches each search hit in full", async () => {
    const { adapter, fetch } = vam(["search-grotesque-ornament", "object-O181802", "object-O507862", "object-O507947"]);
    const q = SubQuery.parse({ id: "sq1", text: "grotesque prints", route: ["vam"], keywords: ["grotesque", "ornament"], date_range: { start: "1500", end: "1600" } });
    const records = await adapter.search(q);
    expect(records.map((r) => r.id)).toEqual(["vam:O181802", "vam:O507862", "vam:O507947"]);
    expect(fetch.calls.filter((c) => c.url.includes("/museumobject/"))).toHaveLength(3);
  });

  it("rejects ids that are not V&A system numbers without a request", async () => {
    const { adapter, fetch } = vam([]);
    expect(await adapter.lookup("../etc")).toBeNull();
    expect(fetch.calls).toHaveLength(0);
  });
});

describe("Rijksmuseum adapter", () => {
  it("tries maker plus title words first, then wider searches", () => {
    const urls = buildRijksSearchUrls({ keywords: ["palmet"], maker: "Sebald Beham" }).map((u) => Object.fromEntries(new URL(u).searchParams));
    expect(urls[0]).toEqual({ creator: "Sebald Beham", title: "palmet" });
    expect(urls[1]).toEqual({ creator: "Sebald Beham" });
    expect(urls[2]).toEqual({ title: "palmet" });
    expect(buildRijksSearchUrls({ keywords: ["grotesk ornament"] }).length).toBeLessThanOrEqual(4);
  });

  it("flattens the Linked Art record for the Beham palmette frieze", async () => {
    const { adapter } = rijks(["object-200485262"]);
    const rec = (await adapter.lookup("200485262"))!;
    expect(rec.id).toBe("rijksmuseum:RP-P-OB-8092");
    expect(rec.title).toBe("Fries met een palmet tussen bladranken");
    expect(rec.creators).toEqual(["Hans Sebald Beham (mentioned on object)"]);
    expect(rec.date).toEqual({ start: "1510", end: "1550" });
    expect(rec.date_text).toBe("1510 - 1550");
    expect(rec.rights).toMatchObject({ status: "public_domain", value: "https://creativecommons.org/publicdomain/mark/1.0/" });
    expect(rec.rights?.note).toContain("publicdomain/zero");
    expect(rec.image_url).toMatch(/^https:\/\/iiif\.micr\.io\//);
    expect(rec.url).toMatch(/^https:\/\/www\.rijksmuseum\.nl\/nl\/collectie\/object\/RP-P-OB-8092/);
    expect(rec.source_links[0]).toMatchObject({ source_id: "rijksmuseum", external_id: "200485262" });
  });

  it("quotes each text statement at its own JSON path and skips sort-order numbers", async () => {
    const { adapter } = rijks(["object-200485262"]);
    const rec = (await adapter.lookup("200485262"))!;
    const passages = await adapter.fetchPassages(rec, ["Beham"]);
    expectFieldQuotesExact(rec, passages);
    // "1" under identified_by[1] is a sort value; "296" is a catalogue number and stays.
    expect(passages.some((p) => locatorPath(p) === "identified_by[1].identified_by[0].content")).toBe(false);
    expect(passages.some((p) => p.text === "296" && locatorPath(p).startsWith("assigned_by[0]"))).toBe(true);
    expect(passages.some((p) => p.text.startsWith("http"))).toBe(false);
    const maker = passages.find((p) => p.text === "printmaker: Hans Sebald Beham (mentioned on object), Germany (possibly)");
    expect(maker?.locator.value).toMatch(/^produced_by\.part\[\d\]\.referred_to_by\[\d\]\.content/);
    // The Rijksmuseum records a scholarly disagreement in its own text; it is quoted, not resolved.
    expect(passages.some((p) => p.text.includes("Fuhring 1989"))).toBe(true);
  });

  it("searches, then resolves each hit", async () => {
    const { adapter } = rijks(["search-beham-palmet", "object-200485262"]);
    const q = SubQuery.parse({ id: "sq1", text: "Other impressions of the palmette frieze", route: ["rijksmuseum"], keywords: ["palmet"], maker: "Sebald Beham" });
    const records = await adapter.search(q);
    expect(records.map((r) => r.id)).toEqual(["rijksmuseum:RP-P-OB-8092"]);
  });
});

describe("related impressions", () => {
  it("matches makers across name orders and role notes, but never anonymous ones", () => {
    expect(sameMaker("Sebald Beham", "Hans Sebald Beham (mentioned on object)")).toBe(true);
    expect(sameMaker("Jacques Androuet Du Cerceau", "Du Cerceau, Jacques Androuet (I)")).toBe(true);
    expect(sameMaker("Cornelis Bos", "Cornelis Floris")).toBe(false);
    expect(sameMaker("Anonymous, Italian, 16th century", "Anonymous, Italian, 16th century")).toBe(false);
    expect(titlesShareWord("Ornament with a Palmette", "Fries met een palmet tussen bladranken")).toBe(true);
    expect(titlesShareWord("Ornament Panel", "Print")).toBe(false);
  });

  it("links the catalog's Chicago Beham impression to the Rijksmuseum one without merging them", async () => {
    const chicago = setup("artic", ["artwork-95548"], (o) => new ArticAdapter(o)).adapter;
    const { adapter: rijksAdapter } = rijks(["object-200485262"]);
    const a = (await chicago.lookup("95548"))!;
    const b = (await rijksAdapter.lookup("200485262"))!;
    const before = structuredClone([a, b]);

    const links = relateImpressions([a, b]);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ kind: "related_impression", record_ids: ["artic:95548", "rijksmuseum:RP-P-OB-8092"], basis: ["maker", "title"] });
    for (const e of links[0]!.evidence) {
      const rec = [a, b].find((r) => r.id === e.record_id)!;
      expect(getPath(rec, e.field)).toBe(e.text);
    }
    // Both records are untouched and keep their own, different dates.
    expect([a, b]).toEqual(before);
    expect(a.date_text).toBe("n.d.");
    expect(b.date_text).toBe("1510 - 1550");
  });

  it("links the Met and V&A sheets from du Cerceau's Livre de grotesques", async () => {
    const met = setup("met", ["object-338721"], (o) => new MetAdapter(o)).adapter;
    const { adapter } = vam(["object-O633583"]);
    const links = relateImpressions([(await met.lookup("338721"))!, (await adapter.lookup("O633583"))!]);
    expect(links.map((l) => l.basis)).toEqual([["maker", "title"]]);
  });

  it("does not link on a shared maker alone, or within one institution", async () => {
    const { adapter } = vam(["object-O643988", "object-O633583"]);
    const { adapter: r } = rijks(["object-200163916"]);
    const bosVam = (await adapter.lookup("O643988"))!;
    const bosRijks = (await r.lookup("200163916"))!;
    expect(relateImpressions([bosVam, bosRijks])).toEqual([]);
    const twin = { ...bosVam, id: "vam:O1", source_links: bosVam.source_links };
    expect(relateImpressions([bosVam, twin])).toEqual([]);
  });

  it("links on a shared catalogue number, quoting each citation exactly", () => {
    const rec = (id: string, source_id: string, title: string): SourceRecord =>
      SourceRecord.parse({
        id,
        source_id,
        title,
        creators: [],
        date: null,
        date_text: null,
        place_text: null,
        url: "https://example.org/x",
        doi: null,
        open_access_url: null,
        image_url: null,
        rights: null,
        source_links: [{ source_id, external_id: id, url: "https://example.org/x" }],
        raw_metadata: {},
        retrieved_at: NOW().toISOString(),
      });
    const passage = (record_id: string, text: string): Passage =>
      Passage.parse({
        id: `${record_id}#field:refs`,
        record_id,
        text,
        locator: { kind: "field", value: "refs" },
        char_offsets: { start: 0, end: text.length },
        is_ocr: false,
        retrieved_from: "https://example.org/x",
      });
    const a = rec("vam:O9", "vam", "Print");
    const b = rec("rijksmuseum:RP-P-1", "rijksmuseum", "Grotesk");
    const pa = passage(a.id, "Schéle, Sune. Cornelis Bos: A Study. Stockholm, 1965, no. 152. ");
    const pb = passage(b.id, "Schéle 152");
    expect(catalogueCitations([pa]).map((c) => c.key)).toEqual(["schele:152"]);
    const links = relateImpressions([a, b], new Map([[a.id, [pa]], [b.id, [pb]]]));
    expect(links[0]?.basis).toEqual(["catalogue_number"]);
    for (const e of links[0]!.evidence) expect([pa.text, pb.text].some((t) => t.includes(e.text))).toBe(true);
    expect(relateImpressions([a, b], new Map([[a.id, [pa]], [b.id, [passage(b.id, "Schéle 2")]]]))).toEqual([]);
  });
});
