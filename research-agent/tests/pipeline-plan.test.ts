import { describe, expect, it, vi } from "vitest";
import { InternetArchiveAdapter } from "../src/adapters/archives/internetarchive.js";
import { createAdapters } from "../src/adapters/index.js";
import { ArticAdapter } from "../src/adapters/museums/artic.js";
import { RijksmuseumAdapter } from "../src/adapters/museums/rijksmuseum.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { SourceAdapter } from "../src/adapters/types.js";
import { loadCatalog } from "../src/catalog/catalog.js";
import { parseArgs, runCli } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { AnthropicLlm, LlmError, MockLlm, OpenAiCompatibleLlm, extractJson } from "../src/llm.js";
import { dedupe, normalizeTitle } from "../src/pipeline/dedupe.js";
import { PlanError, makerName, planFromQuestion, planFromSource, searchWindow, titleKeywords } from "../src/pipeline/plan.js";
import { retrieve } from "../src/pipeline/retrieve.js";
import type { Plan, SourceRecord, SubQuery } from "../src/schemas.js";
import { fixtureRoutes, makeClient } from "./helpers/fakes.js";

const NOW = () => new Date("2026-12-31T03:00:00.000Z");
const VICTORY = "160f6196-72d1-4bbe-977b-aa890f372f3e";
const catalog = loadCatalog("../data/ornaments");

function registry(): AdapterRegistry {
  const { client } = makeClient({});
  return new AdapterRegistry(createAdapters(client, { TOP_N_PER_SUBQUERY: 5 }));
}

function record(over: Partial<SourceRecord> & Pick<SourceRecord, "id" | "source_id" | "title">): SourceRecord {
  return {
    creators: [],
    date: null,
    date_text: null,
    place_text: null,
    url: `https://example.org/${over.id}`,
    doi: null,
    open_access_url: null,
    image_url: null,
    rights: null,
    source_links: [{ source_id: over.source_id, external_id: over.id, url: `https://example.org/${over.id}` }],
    raw_metadata: {},
    retrieved_at: NOW().toISOString(),
    ...over,
  };
}

describe("catalog plans", () => {
  it("plans a catalog entry from rules alone, seeded with its own museum record", () => {
    const plan = planFromSource(catalog, VICTORY, registry());
    expect(plan.mode).toBe("catalog_source");
    expect(plan.seed).toEqual({ source_id: "met", external_id: "407178" });
    expect(plan.sub_questions.map((s) => s.id)).toEqual(["sq1", "sq2", "sq3", "sq4", "sq5", "sq6"]);
    expect(plan.sub_questions[0]!.route).toEqual(["met"]);
    expect(plan.sub_questions[1]!.route).toEqual(["met", "artic", "cleveland", "vam", "rijksmuseum"]);
    // "Anonymous, Italian, 16th century" names no maker, so none is searched for.
    expect(plan.sub_questions.every((s) => s.maker === undefined)).toBe(true);
  });

  it("uses a named maker and drops their alternate names", () => {
    expect(makerName("Girolamo da Carpi (Girolamo Sellari)")).toBe("Girolamo da Carpi");
    expect(makerName("Anonymous, French, 19th century")).toBeUndefined();
    expect(titleKeywords("Design for a Grotesque Wall Decoration")).toEqual(["Grotesque", "Wall", "Decoration"]);
  });

  it("only routes to sources that are registered", () => {
    const { client } = makeClient({});
    const onlyMet = new AdapterRegistry(createAdapters(client, { TOP_N_PER_SUBQUERY: 5 }).filter((a) => ["met", "openalex"].includes(a.id)));
    const plan = planFromSource(catalog, VICTORY, onlyMet);
    expect(new Set(plan.sub_questions.flatMap((s) => s.route))).toEqual(new Set(["met", "openalex"]));
  });

  it("turns catalog date text into a search window, or none", () => {
    expect(searchWindow("1540 after")).toEqual({ start: 1540, end: 1590 });
    expect(searchWindow("1501–56")).toEqual({ start: 1501, end: 1556 });
    expect(searchWindow("1901–2")).toEqual({ start: 1901, end: 1902 });
    expect(searchWindow("ca. 1490")).toEqual({ start: 1480, end: 1500 });
    expect(searchWindow("1771 or before")).toEqual({ start: 1721, end: 1771 });
    expect(searchWindow("19th century")).toEqual({ start: 1800, end: 1899 });
    expect(searchWindow("late 16th–early 17th century")).toEqual({ start: 1500, end: 1699 });
    expect(searchWindow("n.d.")).toBeUndefined();
    expect(searchWindow(null)).toBeUndefined();
  });

  it("plans every catalog entry without error", () => {
    const reg = registry();
    for (const s of catalog.sources) expect(planFromSource(catalog, s.id, reg).sub_questions.length).toBeGreaterThanOrEqual(3);
  });

  it("fails loudly on an unknown catalog id", () => {
    expect(() => planFromSource(catalog, "nope", registry())).toThrow(PlanError);
  });
});

describe("question plans", () => {
  const good = JSON.stringify({
    sub_questions: [
      { text: "Who designed it?", route: ["openalex"], keywords: ["Beham", "palmette"] },
      { text: "Other impressions?", route: ["rijksmuseum", "met"], keywords: ["palmet"], maker: "Sebald Beham" },
      { text: "Period books?", route: ["internetarchive"], keywords: ["Beham ornament"], date_range: { start: "1800", end: "1929" } },
    ],
  });

  it("validates the planner's reply and numbers the sub-questions", async () => {
    const llm = new MockLlm(() => "```json\n" + good + "\n```");
    const plan = await planFromQuestion(llm, "When was Beham's palmette ornament made?", registry());
    expect(plan.sub_questions.map((s) => s.id)).toEqual(["sq1", "sq2", "sq3"]);
    expect(plan.sub_questions[1]!.maker).toBe("Sebald Beham");
    expect(llm.calls).toHaveLength(1);
  });

  it("retries once with the validation error, then succeeds", async () => {
    const replies = [JSON.stringify({ sub_questions: [{ text: "x", route: ["jstor"], keywords: ["x"] }] }), good];
    const llm = new MockLlm(() => replies.shift()!);
    const plan = await planFromQuestion(llm, "q", registry());
    expect(plan.sub_questions).toHaveLength(3);
    expect(llm.calls[1]!.user).toContain("previous reply was invalid");
  });

  it("fails loudly after a second invalid reply", async () => {
    const llm = new MockLlm(() => "I think the answer is 1540.");
    await expect(planFromQuestion(llm, "q", registry())).rejects.toThrow(PlanError);
    expect(llm.calls).toHaveLength(2);
  });

  it("rejects routes to sources that are not registered", async () => {
    const bad = JSON.stringify({ sub_questions: [1, 2, 3].map(() => ({ text: "x", route: ["scihub"], keywords: ["x"] })) });
    await expect(planFromQuestion(new MockLlm(() => bad), "q", registry())).rejects.toThrow(/unknown sources: scihub/);
  });

  it("pulls JSON out of a chatty reply", () => {
    expect(extractJson('Sure! {"a":[1]} Hope that helps.')).toEqual({ a: [1] });
    expect(() => extractJson("no json here")).toThrow();
  });
});

describe("LLM providers", () => {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const base = { model: "m", apiKey: "sk-test-secret", maxRetries: 2, sleep: () => Promise.resolve(), random: () => 0.5 };

  it("sends OpenAI-compatible chat requests and reads the reply", async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, _init?: RequestInit) => Promise.resolve(json({ choices: [{ message: { content: "hi" } }] })));
    const llm = new OpenAiCompatibleLlm({ ...base, baseUrl: "https://llm.example.org/v1", fetchImpl });
    expect(await llm.complete({ task: "t", system: "s", user: "u" })).toBe("hi");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://llm.example.org/v1/chat/completions");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer sk-test-secret");
    expect(JSON.parse(init!.body as string)).toMatchObject({ model: "m", messages: [{ role: "system" }, { role: "user" }] });
  });

  it("sends Anthropic messages requests with its version header", async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, _init?: RequestInit) => Promise.resolve(json({ content: [{ type: "text", text: "ok" }] })));
    const llm = new AnthropicLlm({ ...base, fetchImpl });
    expect(await llm.complete({ task: "t", system: "s", user: "u" })).toBe("ok");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init!.headers).toMatchObject({ "x-api-key": "sk-test-secret", "anthropic-version": "2023-06-01" });
  });

  it("backs off on 429 and 5xx, then succeeds", async () => {
    const replies = [json({}, 429, { "retry-after": "1" }), json({}, 503), json({ choices: [{ message: { content: "done" } }] })];
    const sleeps: number[] = [];
    const llm = new OpenAiCompatibleLlm({ ...base, fetchImpl: () => Promise.resolve(replies.shift()!), sleep: (ms) => Promise.resolve(void sleeps.push(ms)) });
    expect(await llm.complete({ task: "t", system: "s", user: "u" })).toBe("done");
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(1000);
  });

  it("stops at the retry cap, and does not retry client errors", async () => {
    const always503 = vi.fn(() => Promise.resolve(json({ error: "busy" }, 503)));
    await expect(new OpenAiCompatibleLlm({ ...base, fetchImpl: always503 }).complete({ task: "t", system: "s", user: "u" })).rejects.toThrow(/gave up after 3 attempts/);
    expect(always503).toHaveBeenCalledTimes(3);

    const unauthorized = vi.fn(() => Promise.resolve(json({ error: "bad key" }, 401)));
    const err = await new AnthropicLlm({ ...base, fetchImpl: unauthorized }).complete({ task: "t", system: "s", user: "u" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(unauthorized).toHaveBeenCalledTimes(1);
    expect(String((err as Error).message)).not.toContain("sk-test-secret");
  });
});

describe("retrieval", () => {
  const sq = (id: string, route: string[]): SubQuery => ({ id, text: id, route, keywords: ["k"] });
  const plan = (subs: SubQuery[], seed?: Plan["seed"]): Plan => ({ question: "q", mode: "question", seed, sub_questions: subs });
  function fake(id: string, search: SourceAdapter["search"], lookup?: SourceAdapter["lookup"]): SourceAdapter {
    return { id, kind: "archival", search, lookup };
  }

  it("keeps the top N per source, records failures and manual sources as gaps", async () => {
    const many = Array.from({ length: 4 }, (_, i) => record({ id: `ok:${i}`, source_id: "ok", title: `T${i}` }));
    const reg = new AdapterRegistry([
      fake("ok", () => Promise.resolve(many)),
      fake("broken", () => Promise.reject(new Error("HTTP 503 from broken.example"))),
      fake("empty", () => Promise.resolve([])),
    ]);
    const result = await retrieve(plan([sq("sq1", ["ok", "broken"]), sq("sq2", ["empty", "jstor"]), sq("sq3", ["ok"])]), reg, 2);
    expect(result.records.map((r) => `${r.record.id}@${r.sub_question_ids[0]}`)).toEqual(["ok:0@sq1", "ok:1@sq1", "ok:0@sq3", "ok:1@sq3"]);
    expect(result.gaps.map((g) => [g.kind, g.source_id, g.sub_question_id])).toEqual([
      ["manual_import", "jstor", "sq2"],
      ["source_error", "broken", "sq1"],
      ["no_results", "empty", "sq2"],
    ]);
  });

  it("fetches the seed record by id", async () => {
    const seedRec = record({ id: "met:407178", source_id: "met", title: "Victory" });
    const reg = new AdapterRegistry([fake("met", () => Promise.resolve([]), (id) => Promise.resolve(id === "407178" ? seedRec : null))]);
    const result = await retrieve(plan([sq("sq1", ["met"]), sq("sq2", ["met"]), sq("sq3", ["met"])], { source_id: "met", external_id: "407178" }), reg, 5);
    expect(result.records[0]).toEqual({ record: seedRec, sub_question_ids: [] });
  });
});

describe("dedupe", () => {
  it("normalizes titles for matching", () => {
    expect(normalizeTitle("  Maîtres ornemanistes: dessinateurs, peintres…")).toBe("maitres ornemanistes dessinateurs peintres");
  });

  it("keeps same-titled books from different years apart, and merges on DOI", () => {
    const reg = registry();
    const title = "Movie-Struck Girls: Women and Motion Picture Culture after the Nickelodeon";
    const a = record({ id: "openalex:W1", source_id: "openalex", title, date: "2000" });
    const b = record({ id: "openalex:W2", source_id: "openalex", title, date: "2002" });
    expect(dedupe([a, b].map((record) => ({ record, sub_question_ids: ["sq1"] })), reg)).toHaveLength(2);

    const doi = "10.1515/9780691187754";
    const c = { ...a, doi };
    const d = record({ id: "openalex:W3", source_id: "openalex", title: "Movie-struck girls", date: "2002", doi });
    const groups = dedupe([c, d].map((record) => ({ record, sub_question_ids: ["sq1"] })), reg);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.record.source_links.map((l) => l.external_id)).toEqual(["openalex:W1", "openalex:W3"]);
  });

  it("merges two Internet Archive scans of Wildridge's book and keeps both links", async () => {
    const { client } = makeClient(fixtureRoutes("tests/fixtures/internetarchive", ["lookup-grotesqueinchurc00wildrich", "lookup-grotesqueinchurc00wild"]));
    const ia = new InternetArchiveAdapter({ http: client, now: NOW });
    const a = (await ia.lookup("grotesqueinchurc00wildrich"))!;
    const b = (await ia.lookup("grotesqueinchurc00wild"))!;
    const groups = dedupe([{ record: a, sub_question_ids: ["sq3"] }, { record: b, sub_question_ids: ["sq6"] }], registry());
    expect(groups).toHaveLength(1);
    expect(groups[0]!.members).toHaveLength(2);
    expect(groups[0]!.record.source_links.map((l) => l.external_id).sort()).toEqual(["grotesqueinchurc00wild", "grotesqueinchurc00wildrich"]);
    expect(groups[0]!.sub_question_ids).toEqual(["sq3", "sq6"]);
  });

  it("never merges two museum impressions, even of the same print", async () => {
    const chicago = new ArticAdapter({ http: makeClient(fixtureRoutes("tests/fixtures/artic", ["artwork-95548"])).client, now: NOW });
    const rijks = new RijksmuseumAdapter({ http: makeClient(fixtureRoutes("tests/fixtures/rijksmuseum", ["object-200485262"])).client, now: NOW });
    const a = (await chicago.lookup("95548"))!;
    const b = (await rijks.lookup("200485262"))!;
    const sameTitle = { ...b, title: a.title, date: a.date };
    expect(dedupe([a, sameTitle].map((record) => ({ record, sub_question_ids: [] })), registry())).toHaveLength(2);
    // The same object found twice is still one record.
    expect(dedupe([a, a].map((record) => ({ record, sub_question_ids: [] })), registry())).toHaveLength(1);
  });
});

describe("cli dry run", () => {
  const config = parseConfig({ CONTACT_EMAIL: "researcher@example.org", CATALOG_DIR: "../data/ornaments" });

  it("prints the plan for a catalog entry and makes no network calls", async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error("network used during dry run")));
    let out = "";
    const code = await runCli(["--dry-run", "--source", VICTORY], { config, fetchImpl, write: (t) => (out += t) });
    expect(code).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(out).toContain("Catalog object record: met 407178");
    expect(out).toContain("Sources: met, artic, cleveland, vam, rijksmuseum");
    expect(out).toContain("Manual import only");
  });

  it("plans a free question with the LLM but contacts no source", async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error("network used during dry run")));
    const reply = JSON.stringify({ sub_questions: [1, 2, 3].map((n) => ({ text: `q${n}`, route: ["openalex"], keywords: ["grotesque"] })) });
    let out = "";
    await runCli(["--dry-run", "Where", "were", "grotesques", "printed?"], { config, fetchImpl, llm: new MockLlm(() => reply), write: (t) => (out += t) });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(out).toContain("Question: Where were grotesques printed?");
  });

  it("rejects unclear arguments", () => {
    expect(() => parseArgs([])).toThrow(/Usage/);
    expect(() => parseArgs(["q", "--source", "x"])).toThrow(/not both/);
    expect(() => parseArgs(["--sorce", "x"])).toThrow(/Unknown option/);
  });
});
