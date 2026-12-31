import { describe, expect, it } from "vitest";
import {
  GallicaAdapter,
  buildGallicaSearchUrl,
  gallicaCql,
  gallicaPageTextUrl,
  gallicaToSourceRecord,
  parseSruRecords,
  type DcFields,
} from "../src/adapters/archives/gallica.js";
import { InternetArchiveAdapter, buildIaSearchUrl, iaQuery, iaRights, ocrTextFile } from "../src/adapters/archives/internetarchive.js";
import { LocBooksAdapter, LocNewspapersAdapter, LocPhotosAdapter, buildLocSearchUrl, newspaperFullTextUrl } from "../src/adapters/archives/loc.js";
import { OCR_NOTE } from "../src/adapters/archives/ocr.js";
import { getPath } from "../src/adapters/museums/fields.js";
import { DEFAULT_HOST_POLICIES } from "../src/http/policies.js";
import { Passage, SourceRecord, type SubQuery } from "../src/schemas.js";
import { fixtureRoutes, loadFixture, makeClient, type FakeRoute } from "./helpers/fakes.js";

const NOW = () => new Date("2026-12-31T03:00:00.000Z");
const IA = "tests/fixtures/internetarchive";
const GALLICA = "tests/fixtures/gallica";
const LOC = "tests/fixtures/loc";
const GUILMARD = "bpt6k6122798r";
const WILDRIDGE = "grotesqueinchurc00wildrich";

function subQuery(keywords: string[], extra: Partial<SubQuery> = {}): SubQuery {
  return { id: "sq1", text: "test", route: ["x"], keywords, ...extra };
}

function client(dir: string, names: string[], extra: Record<string, FakeRoute> = {}) {
  return makeClient({ ...fixtureRoutes(dir, names), ...extra });
}

/** Every passage must be an exact cut of the document it says it came from. */
function expectExact(passages: Passage[], fieldSource: unknown, ocrDocument: (p: Passage) => string) {
  expect(passages.length).toBeGreaterThan(0);
  for (const p of passages) {
    Passage.parse(p);
    const doc = p.is_ocr ? ocrDocument(p) : (getPath(fieldSource, p.locator.value.split(" (")[0]!) as string);
    expect(typeof doc, `${p.id} has a source document`).toBe("string");
    expect(doc.slice(p.char_offsets.start, p.char_offsets.end), p.id).toBe(p.text);
    if (p.is_ocr) expect(p.locator.value).toContain(OCR_NOTE);
  }
}

describe("Internet Archive", () => {
  it("builds a texts-only Lucene query with the year range", () => {
    expect(iaQuery({ keywords: ["grotesque", "church art"], date_range: { start: "1800", end: "1900-06" } })).toBe(
      'grotesque AND "church art" AND mediatype:texts AND year:[1800 TO 1900]',
    );
    const url = new URL(buildIaSearchUrl({ keywords: ["grotesque"] }, { perPage: 3 }));
    expect(url.hostname).toBe("archive.org");
    expect(url.searchParams.getAll("fl[]")).toContain("possible-copyright-status");
    expect(url.searchParams.get("rows")).toBe("3");
  });

  it("maps search hits without inventing a place or treating the copyright estimate as a determination", async () => {
    const { client: http } = client(IA, ["search-grotesque-ornament"]);
    const adapter = new InternetArchiveAdapter({ http, perPage: 3, now: NOW });
    const records = await adapter.search(
      subQuery(["grotesque", "ornament"], { date_range: { start: "1500", end: "1900" } }),
    );
    expect(records.length).toBe(3);
    for (const r of records) {
      SourceRecord.parse(r);
      expect(r.place_text).toBeNull();
      expect(r.url).toMatch(/^https:\/\/archive\.org\/details\//);
    }
    const alciati = records.find((r) => r.id === "internetarchive:gri_33125008244465")!;
    expect(alciati.date).toBe("1566");
    expect(alciati.rights).toMatchObject({ status: "unknown", field: "possible-copyright-status", value: "NOT_IN_COPYRIGHT" });
  });

  it("quotes the OCR text file exactly and flags it as OCR", async () => {
    const names = [`lookup-${WILDRIDGE}`, `metadata-${WILDRIDGE}`, `text-${WILDRIDGE}`];
    const { client: http, fetch } = client(IA, names);
    const adapter = new InternetArchiveAdapter({ http, now: NOW });
    const rec = (await adapter.lookup(WILDRIDGE))!;
    expect(rec.title).toBe("The grotesque in church art");
    expect(rec.date).toBe("1899");

    const passages = await adapter.fetchPassages(rec, ["memorial erections"]);
    const text = loadFixture(IA, `text-${WILDRIDGE}`).body;
    expectExact(passages, (rec.raw_metadata as { doc: unknown }).doc, () => text);
    const ocr = passages.filter((p) => p.is_ocr);
    expect(ocr.length).toBeGreaterThan(0);
    expect(ocr[0]!.text).toContain("memorial  erections");
    expect(ocr[0]!.locator.kind).toBe("span");
    expect(fetch.calls.some((c) => c.url.includes("/download/"))).toBe(true);
  });

  it("keeps the two scans of one book as separate records with matching title and year", async () => {
    const { client: http } = client(IA, [`lookup-${WILDRIDGE}`, "lookup-grotesqueinchurc00wild"]);
    const adapter = new InternetArchiveAdapter({ http, now: NOW });
    const a = (await adapter.lookup(WILDRIDGE))!;
    const b = (await adapter.lookup("grotesqueinchurc00wild"))!;
    expect(a.id).not.toBe(b.id);
    expect([a.title, a.date]).toEqual([b.title, b.date]);
  });

  it("never reads text from restricted items or private files", () => {
    const files = [{ name: "x_djvu.txt", format: "DjVuTXT" }];
    expect(ocrTextFile({ files }, "x")).toBe("x_djvu.txt");
    expect(ocrTextFile({ files, metadata: { "access-restricted-item": "true" } }, "x")).toBeNull();
    expect(ocrTextFile({ files, is_dark: true }, "x")).toBeNull();
    expect(ocrTextFile({ files: [{ ...files[0]!, private: "true" }] }, "x")).toBeNull();
    expect(ocrTextFile({ files: [{ name: "x.pdf", format: "Text PDF" }] }, "x")).toBeNull();
  });

  it("reads open licenses from licenseurl", () => {
    expect(iaRights({ licenseurl: "http://creativecommons.org/publicdomain/zero/1.0/" })?.status).toBe("cc0");
    expect(iaRights({ licenseurl: "http://creativecommons.org/publicdomain/mark/1.0/" })?.status).toBe("public_domain");
    expect(iaRights({ licenseurl: "http://creativecommons.org/licenses/by-nc/4.0/" })?.status).toBe("restricted");
    expect(iaRights({})).toBeNull();
  });
});

describe("Gallica", () => {
  it("searches through the openapi.bnf.fr gateway with CQL", () => {
    expect(gallicaCql({ keywords: ["grotesques", 'Cornelis "Bos"'], date_range: { start: "1500", end: "1600" } })).toBe(
      'gallica all "grotesques" and gallica all "Cornelis Bos" and dc.date >= "1500" and dc.date <= "1600"',
    );
    const url = new URL(buildGallicaSearchUrl({ keywords: ["x"] }, { perPage: 80 }));
    expect(url.hostname).toBe("openapi.bnf.fr");
    expect(url.searchParams.get("maximumRecords")).toBe("50");
    expect(gallicaPageTextUrl(GUILMARD, 512)).toBe(`https://openapi.bnf.fr/texte/brut/gallica/1.0.0/ark:/12148/${GUILMARD}/f512.texteBrut`);
  });

  it("parses Dublin Core records with entities decoded and values kept as published", async () => {
    const { client: http } = client(GALLICA, ["search-maitres-ornemanistes"]);
    const adapter = new GallicaAdapter({ http, perPage: 3, now: NOW });
    const records = await adapter.search(subQuery(["maitres ornemanistes"]));
    const guilmard = records.find((r) => r.id === `gallica:${GUILMARD}`)!;
    expect(guilmard.title.startsWith("Les maîtres ornemanistes")).toBe(true);
    expect(guilmard.date).toBe("1880");
    expect(guilmard.creators[0]).toMatch(/^Guilmard, Désiré/);
    expect(guilmard.rights).toMatchObject({ status: "public_domain", field: "dc:rights[0]", value: "domaine public" });
    expect(guilmard.place_text).toBeNull();
    // Manuscript dates like "1410-1411" become ranges, with the text kept.
    const pizan = records.find((r) => r.date_text === "1410-1411")!;
    expect(pizan.date).toEqual({ start: "1410", end: "1411" });
  });

  it("quotes page OCR for the views Gallica reports as hits", async () => {
    const names = ["search-maitres-ornemanistes", `occurrences-${GUILMARD}`, `text-${GUILMARD}-f512`, `text-${GUILMARD}-f544`];
    const { client: http } = client(GALLICA, names);
    const adapter = new GallicaAdapter({ http, perPage: 3, now: NOW });
    const rec = (await adapter.search(subQuery(["maitres ornemanistes"]))).find(
      (r) => r.id === `gallica:${GUILMARD}`,
    )!;
    const passages = await adapter.fetchPassages(rec, ["Cornelis Floris"]);
    const pageText = (p: Passage) => loadFixture(GALLICA, `text-${GUILMARD}-${p.locator.value.match(/view (f\d+)/)![1]}`).body;
    expectExact(passages, (rec.raw_metadata as { dc: DcFields }).dc, pageText);

    const f512 = passages.filter((p) => p.locator.value.startsWith("view f512"));
    expect(f512.some((p) => p.text.includes("Genre Cornelis Floris."))).toBe(true);
    // f544 is a fuzzy hit without the exact words, so its opening is quoted and labelled as such.
    const f544 = passages.filter((p) => p.locator.value.startsWith("view f544"));
    expect(f544).toHaveLength(1);
    expect(f544[0]!.locator.value).toContain("no search term found verbatim");
  });

  it("replaces escaped line-break markup and says so", async () => {
    const dc: DcFields = { "dc:title": ["T"], "dc:identifier": ["https://gallica.bnf.fr/ark:/12148/bpt6k1"], "dc:description": ["Avec mode texte"] };
    const rec = gallicaToSourceRecord(dc, "https://openapi.bnf.fr/recherche/sru/gallica/1.0.0/sru", NOW().toISOString())!;
    const occ = "https://openapi.bnf.fr/occurence/texte/gallica/1.0.0/ContentSearch?ark=ark%3A%2F12148%2Fbpt6k1&query=rinceaux";
    const { client: http } = makeClient({
      "https://openapi.bnf.fr/robots.txt": { status: 404 },
      [occ]: { body: "<results><items><item><p_id>PAG_3</p_id></item></items></results>", headers: { "content-type": "text/xml" } },
      [gallicaPageTextUrl("bpt6k1", 3)]: { body: "Frise de rinceaux.<escape><br/></escape>Suite.", headers: { "content-type": "text/plain" } },
    });
    const passages = await new GallicaAdapter({ http, now: NOW }).fetchPassages(rec, ["rinceaux"]);
    const ocr = passages.find((p) => p.is_ocr)!;
    expect(ocr.text).toBe("Frise de rinceaux.\nSuite.");
    expect(ocr.locator.value).toContain("markup replaced with newlines");
  });

  it("makes no text requests for documents without text mode", async () => {
    const dc: DcFields = { "dc:title": ["Estampe"], "dc:identifier": ["https://gallica.bnf.fr/ark:/12148/btv1b2"], "dc:type": ["image"] };
    const rec = gallicaToSourceRecord(dc, "https://openapi.bnf.fr/recherche/sru/gallica/1.0.0/sru", NOW().toISOString())!;
    const { client: http, fetch } = makeClient({});
    const passages = await new GallicaAdapter({ http, now: NOW }).fetchPassages(rec, ["Estampe"]);
    expect(passages.every((p) => !p.is_ocr)).toBe(true);
    expect(fetch.calls).toHaveLength(0);
  });

  it("surfaces SRU diagnostics instead of returning an empty result", () => {
    expect(() => parseSruRecords("<diag:diagnostic><diag:message>Query syntax error</diag:message></diag:diagnostic>")).toThrow(/Query syntax error/);
  });

  it("spaces requests for the strictest Gallica quota", () => {
    expect(DEFAULT_HOST_POLICIES["openapi.bnf.fr"]!.minIntervalMs).toBeGreaterThanOrEqual(6_000);
  });
});

describe("Library of Congress", () => {
  const disallowSearch = {
    "https://www.loc.gov/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /search\nCrawl-delay: 5\n", headers: { "content-type": "text/plain" } },
  };

  it("uses collection and format endpoints, never /search or the retired Chronicling America API", () => {
    for (const path of ["/collections/chronicling-america/", "/photos/", "/books/"]) {
      const url = new URL(buildLocSearchUrl(path, { keywords: ["moving picture"], date_range: { start: "1908", end: "1912" } }));
      expect(url.hostname).toBe("www.loc.gov");
      expect(url.pathname.startsWith("/search")).toBe(false);
      expect(url.searchParams.get("dates")).toBe("1908/1912");
      expect(url.searchParams.get("fo")).toBe("json");
    }
    expect(DEFAULT_HOST_POLICIES["www.loc.gov"]!.timeoutMs).toBeGreaterThanOrEqual(60_000);
  });

  it("answers the silent-film smoke question with exact newspaper OCR, flagged as OCR", async () => {
    const names = ["newspapers-moving-picture-audience", "newspapers-fulltext-0", "newspapers-fulltext-1"];
    const { client: http } = makeClient({ ...fixtureRoutes(LOC, names), ...disallowSearch });
    const adapter = new LocNewspapersAdapter({ http, perPage: 2, now: NOW });
    const records = await adapter.search(
      subQuery(["moving picture audience"], { date_range: { start: "1908", end: "1912" } }),
    );
    expect(records.map((r) => r.id)).toEqual(["loc-newspapers:sn83016689-1912-12-16-ed-1-1078", "loc-newspapers:sn84020558-1912-12-27-ed-1-0471"]);
    expect(records[0]!.date).toBe("1912-12-16");
    expect(records[0]!.place_text).toBeNull();

    const fullText = (i: number) => (p: Passage) => {
      const body = JSON.parse(loadFixture(LOC, `newspapers-fulltext-${i}`).body) as Record<string, { full_text: string }>;
      expect(p.retrieved_from).toBe(loadFixture(LOC, `newspapers-fulltext-${i}`).request_url);
      return Object.values(body)[0]!.full_text;
    };
    for (const [i, rec] of records.entries()) {
      const passages = await adapter.fetchPassages(rec, ["moving picture", "audience"]);
      expectExact(passages, (rec.raw_metadata as { result: unknown }).result, fullText(i));
      const ocr = passages.filter((p) => p.is_ocr);
      expect(ocr.length).toBeGreaterThan(0);
      expect(ocr.every((p) => p.locator.kind === "page")).toBe(true);
      expect(ocr.some((p) => /moving\s+picture/i.test(p.text))).toBe(true);
    }
  });

  it("only builds full-text URLs for NDNP segments on tile.loc.gov", () => {
    const good = "https://tile.loc.gov/text-services/word-coordinates-service?format=alto_xml&segment=%2Fservice%2Fndnp%2Fa%2Fb%2F1.xml&q=x";
    expect(newspaperFullTextUrl({ word_coordinates_url: good })).toBe(
      "https://tile.loc.gov/text-services/word-coordinates-service?segment=/service/ndnp/a/b/1.xml&format=alto_xml&full_text=1",
    );
    expect(newspaperFullTextUrl({ word_coordinates_url: good.replace("tile.loc.gov", "example.org") })).toBeNull();
    expect(newspaperFullTextUrl({ word_coordinates_url: good.replace("%2Fservice%2Fndnp", "%2Fother") })).toBeNull();
    expect(newspaperFullTextUrl({})).toBeNull();
  });

  it("quotes Prints and Photographs fields and keeps the rights advisory verbatim", async () => {
    const { client: http, fetch } = makeClient({ ...fixtureRoutes(LOC, ["photos-ornament-design"]), ...disallowSearch });
    const adapter = new LocPhotosAdapter({ http, perPage: 2, now: NOW });
    const [rec] = await adapter.search(subQuery(["ornament design"]));
    expect(rec!.title).toBe("Transfer ornaments designed for use on carriages, cutters, sleighs, etc.");
    expect(rec!.creators).toEqual(["Palm Bros. & Co. (Cincinnati, Ohio)"]);
    expect(rec!.rights).toMatchObject({ status: "unknown", field: "item.rights_advisory" });
    expect(rec!.rights!.value.startsWith("Rights status of individual images not evaluated.")).toBe(true);
    const before = fetch.calls.length;
    const passages = await adapter.fetchPassages(rec!, ["ornament"]);
    expectExact(passages, (rec!.raw_metadata as { result: unknown }).result, () => "");
    expect(passages.every((p) => !p.is_ocr)).toBe(true);
    expect(fetch.calls.length).toBe(before);
  });

  it("quotes book OCR by page image from the full-text derivative", async () => {
    const { client: http } = makeClient({ ...fixtureRoutes(LOC, ["books-ornament-grotesque", "books-fulltext-0"]), ...disallowSearch });
    const adapter = new LocBooksAdapter({ http, perPage: 2, now: NOW });
    const [rec] = await adapter.search(subQuery(["ornament grotesque"]));
    expect(rec!.title).toBe("A history of caricature and grotesque in literature and art");
    expect(rec!.date).toBe("1875");
    const pages = JSON.parse(loadFixture(LOC, "books-fulltext-0").body) as Record<string, { fulltext: string }>;
    const passages = await adapter.fetchPassages(rec!, ["grotesque"]);
    expectExact(passages, (rec!.raw_metadata as { result: unknown }).result, (p) => pages[p.locator.value.match(/^image (\d+)/)![1]!]!.fulltext);
    const ocr = passages.filter((p) => p.is_ocr);
    expect(ocr.length).toBeGreaterThan(0);
    expect(ocr.length).toBeLessThanOrEqual(3);
  });
});
