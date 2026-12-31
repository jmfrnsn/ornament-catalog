import { describe, expect, it } from "vitest";
import {
  OpenAlexAdapter,
  buildSearchUrl,
  normalizeDoi,
  rebuildAbstract,
  searchExpression,
  toSourceRecord,
  workDate,
  type OpenAlexWork,
} from "../src/adapters/openalex.js";
import { Passage, SourceRecord, type SubQuery } from "../src/schemas.js";
import { fixtureRoutes, loadFixture, makeClient } from "./helpers/fakes.js";

const DIR = "tests/fixtures/openalex";
const NOW = () => new Date("2026-12-31T02:00:00.000Z");

const subQuery = (keywords: string[]): SubQuery => ({
  id: "sq1",
  text: "What do scholars say about early film audiences?",
  route: ["openalex"],
  keywords,
});

function adapterWith(names: string[], extra: Partial<ConstructorParameters<typeof OpenAlexAdapter>[0]> = {}) {
  const { client, fetch } = makeClient(fixtureRoutes(DIR, names));
  return { adapter: new OpenAlexAdapter({ http: client, perPage: 10, now: NOW, ...extra }), fetch };
}

describe("OpenAlex request building", () => {
  it("quotes phrases, ANDs keywords, and caps operators", () => {
    expect(searchExpression(["silent film", "audiences"])).toBe('"silent film" audiences');
    expect(searchExpression(["a", "b", "c"], "OR")).toBe("a OR b OR c");
    expect(searchExpression(['bad "quote" (x)', "ok"])).toBe('"bad quote x" ok');
    expect(searchExpression(["1", "2", "3", "4", "5", "6", "7"]).split(" ")).toHaveLength(5);
  });

  it("sends mailto only when there is no API key, and never puts the key in the URL", () => {
    const withMail = new URL(buildSearchUrl(["film"], { mailto: "a@b.org" }));
    expect(withMail.searchParams.get("mailto")).toBe("a@b.org");
    const withKey = buildSearchUrl(["film"], { mailto: "a@b.org", apiKey: "secret-key" });
    expect(withKey).not.toContain("mailto");
    expect(withKey).not.toContain("secret-key");
  });

  it("sends the API key as a bearer header", async () => {
    const name = "search-and-silent-film-audiences";
    const { adapter, fetch } = adapterWith([name], { apiKey: "oa-test-key" });
    await adapter.search(subQuery(["silent film", "audiences"]));
    const call = fetch.calls.find((c) => c.url.startsWith("https://api.openalex.org/works"))!;
    expect(call.headers.Authorization).toBe("Bearer oa-test-key");
    expect(call.url).not.toContain("oa-test-key");
  });
});

describe("OpenAlex field mapping", () => {
  const base: OpenAlexWork = { id: "https://openalex.org/W1", display_name: "T" };

  it("normalizes DOIs to bare lowercase form", () => {
    expect(normalizeDoi("https://doi.org/10.1093/ABC.123")).toBe("10.1093/abc.123");
    expect(normalizeDoi("doi:10.1000/x")).toBe("10.1000/x");
    expect(normalizeDoi("not a doi")).toBeNull();
    expect(normalizeDoi(null)).toBeNull();
  });

  it("respects publication_date_precision instead of reporting padded dates", () => {
    expect(workDate({ ...base, publication_date: "1994-01-01", publication_date_precision: "year" })).toBe("1994");
    expect(workDate({ ...base, publication_date: "1994-03-01", publication_date_precision: "month" })).toBe("1994-03");
    expect(workDate({ ...base, publication_date: "1994-03-17", publication_date_precision: "day" })).toBe("1994-03-17");
    expect(workDate({ ...base, publication_date: "1994-03-01", publication_date_precision: null })).toBe("1994");
    expect(workDate({ ...base, publication_year: 2001 })).toBe("2001");
    expect(workDate(base)).toBeNull();
  });

  it("rebuilds an abstract from the inverted index in position order", () => {
    expect(rebuildAbstract({ audiences: [1], Early: [0], "hissed.": [2] })).toBe("Early audiences hissed.");
    expect(rebuildAbstract(null)).toBeNull();
    expect(rebuildAbstract({})).toBeNull();
  });

  it("keeps an arXiv copy as a second source link for later dedupe", () => {
    const rec = toSourceRecord(
      { ...base, ids: { arxiv: "https://arxiv.org/abs/2101.00001" } },
      "https://api.openalex.org/works?search=x",
      NOW().toISOString(),
    )!;
    expect(rec.source_links.map((l) => l.source_id)).toEqual(["openalex", "arxiv"]);
  });

  it("drops works with no title rather than inventing one", () => {
    expect(toSourceRecord({ id: "https://openalex.org/W2", display_name: null }, "https://x.org", NOW().toISOString())).toBeNull();
  });
});

describe("OpenAlex adapter against recorded responses", () => {
  it("maps every recorded work to a valid SourceRecord with traceable fields", async () => {
    const name = "search-and-silent-film-audiences";
    const { adapter } = adapterWith([name]);
    const records = await adapter.search(subQuery(["silent film", "audiences"]));
    const raw = JSON.parse(loadFixture(DIR, name).body) as { results: Array<{ id: string; doi?: string | null }> };

    expect(records.length).toBeGreaterThan(0);
    for (const rec of records) {
      expect(() => SourceRecord.parse(rec)).not.toThrow();
      const source = raw.results.find((w) => w.id.endsWith(rec.id.replace("openalex:", "")));
      expect(source, rec.id).toBeDefined();
      // A DOI is only ever the one OpenAlex supplied, normalized.
      expect(rec.doi).toBe(normalizeDoi(source!.doi));
      expect(rec.url).toMatch(/^https:\/\/openalex\.org\/W\d+$/);
    }
  });

  it("cuts abstract passages as exact substrings of the rebuilt abstract", async () => {
    const name = "search-and-silent-film-audiences";
    const { adapter } = adapterWith([name]);
    const records = await adapter.search(subQuery(["silent film", "audiences"]));
    const withAbstract = records.filter((r) => (r.raw_metadata.work as OpenAlexWork).abstract_inverted_index);
    expect(withAbstract.length).toBeGreaterThan(0);

    for (const rec of withAbstract) {
      const abstract = rebuildAbstract((rec.raw_metadata.work as OpenAlexWork).abstract_inverted_index)!;
      const passages = await adapter.fetchPassages(rec, ["audience", "film"]);
      expect(passages.length).toBeGreaterThan(0);
      for (const p of passages) {
        expect(() => Passage.parse(p)).not.toThrow();
        expect(abstract.slice(p.char_offsets.start, p.char_offsets.end)).toBe(p.text);
        expect(p.is_ocr).toBe(false);
        expect(p.locator.kind).toBe("abstract");
      }
    }
  });

  it("returns no passages for a work without an abstract", async () => {
    const rec = toSourceRecord({ id: "https://openalex.org/W9", display_name: "No abstract" }, "https://x.org", NOW().toISOString())!;
    const { adapter } = adapterWith([]);
    expect(await adapter.fetchPassages(rec, ["film"])).toEqual([]);
  });

  it("widens once with OR when the strict query finds fewer than 3 works", async () => {
    const { adapter, fetch } = adapterWith(["search-and-narrow", "search-or-narrow"]);
    const keywords = ["nickelodeon", "hissing", "trade press", "Bijou"];
    const records = await adapter.search(subQuery(keywords));
    const apiCalls = fetch.calls.filter((c) => c.url.startsWith("https://api.openalex.org/works"));

    // Recorded: the strict query matched 0 works, so the adapter widened once.
    expect(apiCalls).toHaveLength(2);
    expect(new URL(apiCalls[1]!.url).searchParams.get("search")).toBe('nickelodeon OR hissing OR "trade press" OR Bijou');
    expect(records.length).toBe(10);
    expect(new Set(records.map((r) => r.id)).size).toBe(records.length);
  });

  it("does not widen when the strict query already has enough works", async () => {
    const { adapter, fetch } = adapterWith(["search-and-silent-film-audiences"]);
    await adapter.search(subQuery(["silent film", "audiences"]));
    expect(fetch.calls.filter((c) => c.url.startsWith("https://api.openalex.org/works"))).toHaveLength(1);
  });

  it("explains a spent budget instead of retrying for an hour", async () => {
    const url = buildSearchUrl(["film"], { perPage: 10 });
    const { client } = makeClient({
      "https://api.openalex.org/robots.txt": { status: 200, body: "User-agent: *\nAllow: /\n", headers: { "content-type": "text/plain" } },
      [url]: { status: 429, headers: { "retry-after": "2757" }, body: '{"error":"Rate limit exceeded"}' },
    });
    const adapter = new OpenAlexAdapter({ http: client, perPage: 10, now: NOW });
    await expect(adapter.search(subQuery(["film"]))).rejects.toThrow(/set OPENALEX_API_KEY/);
  });
});
