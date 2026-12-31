// No-key mode: museum record fields read by fixed rules, with no AI model.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAdapters } from "../src/adapters/index.js";
import { ArticAdapter } from "../src/adapters/museums/artic.js";
import { ClevelandAdapter } from "../src/adapters/museums/cleveland.js";
import { MetAdapter } from "../src/adapters/museums/met.js";
import { RijksmuseumAdapter } from "../src/adapters/museums/rijksmuseum.js";
import { VamAdapter } from "../src/adapters/museums/vam.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { SourceAdapter } from "../src/adapters/types.js";
import { loadCatalog } from "../src/catalog/catalog.js";
import { runCli } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import type { ReviewExport } from "../src/export/review.js";
import type { HttpClient } from "../src/http/client.js";
import type { GroupPassages } from "../src/pipeline/extract.js";
import { extractByRules, titleMatchesSearch } from "../src/pipeline/rules.js";
import type { RunResult } from "../src/pipeline/run.js";
import { verifyClaims } from "../src/pipeline/verify.js";
import { findProvenanceViolations } from "../src/provenance.js";
import { fixtureRoutes, loadFixture, makeClient, tempDir, type FakeRoute } from "./helpers/fakes.js";

const NOW = () => new Date("2026-12-31T03:00:00.000Z");
type Ctor = new (o: { http: HttpClient; now: () => Date }) => SourceAdapter;

async function item(kind: string, A: Ctor, fixture: string, id: string): Promise<GroupPassages> {
  const http = makeClient(fixtureRoutes(`tests/fixtures/${kind}`, [fixture])).client;
  const adapter = new A({ http, now: NOW });
  const record = (await adapter.lookup!(id))!;
  const passages = await adapter.fetchPassages!(record, []);
  return { group: { record, members: [record], sub_question_ids: ["sq2"] }, passages, subQuestions: [] };
}

const claims = async (...args: Parameters<typeof item>) => extractByRules(await item(...args)).map((d) => [d.type, d.value]);

describe("reading museum fields by rules", () => {
  it("reads the Met's date, maker and design source, and keeps a publisher apart", async () => {
    expect(await claims("met", MetAdapter, "object-407178", "407178")).toEqual([
      ["date", "1540 after"],
      ["maker", "Anonymous, Italian, 16th century"],
      ["design_source", "After Cornelis Massys"],
    ]);
    expect(await claims("met", MetAdapter, "object-370982", "370982")).toEqual([
      ["date", "1541"],
      ["maker", "Engraved by Enea Vico"],
      ["other", "Published by Tommaso Barlacchi"],
    ]);
  });

  it("tells a V&A place of publication from a place of production", async () => {
    const bos = await claims("vam", VamAdapter, "object-O643988", "O643988");
    expect(bos).toContainEqual(["place_published", "Antwerp"]);
    expect(bos).not.toContainEqual(["place_made", "Antwerp"]);
    expect(await claims("vam", VamAdapter, "object-O181802", "O181802")).toContainEqual(["place_made", "Antwerp"]);
  });

  it("reads Rijksmuseum roles once, in English", async () => {
    expect(await claims("rijksmuseum", RijksmuseumAdapter, "object-200485262", "200485262")).toEqual([
      ["design_source", "Hans Sebald Beham (mentioned on object)"],
      ["maker", "Hans Sebald Beham (mentioned on object)"],
      ["other", "anonymous"],
      ["date", "1510 - 1550"],
    ]);
  });

  it("never turns Chicago's place of origin or Cleveland's culture into a place of production", async () => {
    const chicago = await claims("artic", ArticAdapter, "artwork-95548", "95548");
    expect(chicago).toEqual([
      ["date", "n.d."],
      ["maker", "Sebald Beham"],
      ["other", "Germany"],
    ]);
    const cleveland = await claims("cleveland", ClevelandAdapter, "artwork-1952.291", "1952.291");
    expect(cleveland).toEqual([
      ["date", "1784"],
      ["maker", "Giacomo Cavenezia (Italian)"],
    ]);
  });

  it("names the field in each statement and quotes it exactly", async () => {
    const it = await item("vam", VamAdapter, "object-O643988", "O643988");
    const drafts = extractByRules(it);
    expect(drafts.find((d) => d.type === "place_published")!.statement).toBe('Victoria and Albert Museum gives the place of publication as "Antwerp" (association: Published).');
    const { claims: verified } = await verifyClaims(null, drafts, new Map(it.passages.map((p) => [p.id, p])));
    expect(verified).toHaveLength(drafts.length);
    expect(findProvenanceViolations(verified, it.passages)).toEqual([]);
  });

  it("matches titles on shared content words, not stopwords", () => {
    const sq = { id: "sq2", text: "t", route: ["met"], keywords: ["Grotesque", "Victory", "Figure"] };
    expect(titleMatchesSearch("Grotesque Panel with a Winged Figure supporting a Pergola", [sq])).toBe(true);
    expect(titleMatchesSearch("Grotesque profile: man in a high cap", [sq])).toBe(false);
    expect(titleMatchesSearch("Burgonet", [{ ...sq, keywords: ["Grotesque", "ornament"] }])).toBe(false);
    expect(titleMatchesSearch("Design for grotesque ornament", [{ ...sq, keywords: ["Grotesque", "ornament"] }])).toBe(true);
    const one = { ...sq, keywords: ["Ornamental"] };
    expect(titleMatchesSearch("Ornamental Brooch", [one], "Ornamental design")).toBe(false);
    expect(titleMatchesSearch("Ornamental Design with a Bat in the Centre", [one], "Ornamental design")).toBe(true);
  });

  it("reads nothing from sources it has no rules for", () => {
    const record = { id: "openalex:W1", source_id: "openalex" } as GroupPassages["group"]["record"];
    expect(extractByRules({ group: { record, members: [record], sub_question_ids: ["sq1"] }, passages: [], subQuestions: [] })).toEqual([]);
  });
});

describe("a catalog entry with no key", () => {
  const VICTORY = "160f6196-72d1-4bbe-977b-aa890f372f3e";

  function routes(): Record<string, FakeRoute> {
    const f = loadFixture("tests/fixtures/met", "search-grotesque-ornament");
    return {
      ...fixtureRoutes("tests/fixtures/met", ["object-407178", "object-370982", "object-337560", "object-338721"]),
      "https://collectionapi.metmuseum.org/public/collection/v1.1/search?q=Grotesque+Victory+Figure&dateBegin=1490&dateEnd=1640&limit=5": { status: 200, body: f.body },
    };
  }

  async function run() {
    const dir = tempDir();
    const config = parseConfig({ CONTACT_EMAIL: "researcher@example.org", RUNS_DIR: join(dir, "runs"), EXPORTS_DIR: join(dir, "exports"), CACHE_DIR: join(dir, "cache"), LLM_PROVIDER: "none" });
    const { client, fetch } = makeClient(routes());
    const registry = new AdapterRegistry(createAdapters(client, config));
    let report = "";
    const code = await runCli(["--source", VICTORY], { config, registry, catalog: loadCatalog("../data/ornaments"), db: null, write: (t) => (report += t), status: () => undefined });
    const id = readdirSync(config.RUNS_DIR)[0]!.replace(/\.json$/, "");
    const result = JSON.parse(readFileSync(join(config.RUNS_DIR, `${id}.json`), "utf8")) as RunResult;
    const review = JSON.parse(readFileSync(join(config.EXPORTS_DIR, `${id}.review.json`), "utf8")) as ReviewExport;
    return { code, report, result, review, fetch };
  }

  it("runs without a model, searching only museums, and says what it skipped", async () => {
    const { code, report, result, fetch } = await run();
    expect(code).toBe(0);
    expect(result.mode).toBe("rules");
    const museumHosts = /(metmuseum\.org|artic\.edu|clevelandart\.org|vam\.ac\.uk|rijksmuseum\.nl)$/;
    for (const c of fetch.calls) expect(new URL(c.url).hostname).toMatch(museumHosts);
    expect(result.gaps.some((g) => g.kind === "needs_model" && /openalex/.test(g.message))).toBe(true);
    expect(report).toContain("Read without an AI model");
    expect(report).toContain('The Met gives the date as "1540 after".');
    expect(report).toContain('> "After Cornelis Massys"');
    expect(findProvenanceViolations(result.claims, result.passages)).toEqual([]);
  });

  it("proposes notes from the object's own record and no origin from a nationality", async () => {
    const { review } = await run();
    expect(review.notes?.proposed_text).toBe('"1540 after" (The Met)\n"Anonymous, Italian, 16th century" (The Met)\n"After Cornelis Massys" (The Met)');
    expect(review.origins).toEqual([]);
    // The fixture's search hits share only "grotesque" with the search, so none is read.
    expect(review.candidate_sources).toEqual([]);
  });

  it("reads only search results whose titles match the search", async () => {
    const { result } = await run();
    expect(result.groups.map((g) => g.record.id)).toEqual(["met:407178"]);
    expect(result.gaps.some((g) => g.kind === "needs_model" && /3 search result\(s\) not read/.test(g.message))).toBe(true);
  });

  it("refuses an open question without a model, and says how to proceed", async () => {
    const config = parseConfig({ CONTACT_EMAIL: "researcher@example.org", LLM_PROVIDER: "none", CACHE_DIR: join(tempDir(), "cache") });
    await expect(runCli(["Who engraved this?"], { config, write: () => undefined })).rejects.toThrow("--source");
  });
});
