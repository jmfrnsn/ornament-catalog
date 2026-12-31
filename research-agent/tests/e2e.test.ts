// A whole run through the CLI, with recorded museum responses and a scripted
// model. No request leaves the process.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAdapters } from "../src/adapters/index.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { loadCatalog } from "../src/catalog/catalog.js";
import { runCli } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { catalogEra, countryFor, type ReviewExport } from "../src/export/review.js";
import { MockLlm, type LlmRequest } from "../src/llm.js";
import type { RunResult } from "../src/pipeline/run.js";
import { findProvenanceViolations } from "../src/provenance.js";
import { renderReport } from "../src/report.js";
import { saveRows, toRows, type TableWriter } from "../src/storage.js";
import { fixtureRoutes, loadFixture, makeClient, tempDir, type FakeRoute } from "./helpers/fakes.js";

const VICTORY = "160f6196-72d1-4bbe-977b-aa890f372f3e";
const catalog = loadCatalog("../data/ornaments");

/** Saved search responses answer the plan's own search URLs. Anything else gets a 404. */
function routes(): Record<string, FakeRoute> {
  const met = fixtureRoutes("tests/fixtures/met", ["object-407178", "object-370982", "object-337560", "object-338721"]);
  const vam = fixtureRoutes("tests/fixtures/vam", ["object-O181802", "object-O507862", "object-O507947"]);
  const asRoute = (dir: string, name: string): FakeRoute => {
    const f = loadFixture(dir, name);
    return { status: f.status, body: f.body, headers: { "content-type": f.content_type } };
  };
  return {
    ...met,
    ...vam,
    "https://collectionapi.metmuseum.org/public/collection/v1.1/search?q=Grotesque+Victory+Figure&dateBegin=1490&dateEnd=1640&limit=3": asRoute("tests/fixtures/met", "search-grotesque-ornament"),
    "https://api.vam.ac.uk/v2/objects/search?q=Grotesque+ornament&page_size=3": asRoute("tests/fixtures/vam", "search-grotesque-ornament"),
  };
}

/** Field paths a scripted extractor turns into claims, by claim type. */
const FIELD_TYPES: Array<[RegExp, string]> = [
  [/Date|productionDates|date/i, "date"],
  [/artistDisplayName|constituents|artistMakerPerson/i, "maker"],
  [/association: Published/, "place_published"],
];

/**
 * A model stand-in that reads the prompts it is given. The extractor quotes
 * real passage text, plus one invented quote that verification must drop.
 */
function scriptedLlm() {
  return new MockLlm((req: LlmRequest) => {
    if (req.task === "extract") {
      const sqs = [...req.user.matchAll(/^- (sq\d+):/gm)].map((m) => m[1]!);
      const blocks = [...req.user.matchAll(/^(P\d+) \((\w+): ([^\n]*)\)[^\n]*:\n([^\n]+)/gm)];
      const claims: Array<{ statement: string; type: string; subject: string; value: string; sub_questions: string[]; quotes: Array<{ passage: string; text: string }> }> = [];
      for (const [, label, , locator, firstLine] of blocks) {
        const type = FIELD_TYPES.find(([re]) => re.test(locator!))?.[1];
        if (!type || claims.some((c) => c.type === type)) continue;
        const text = firstLine!.trim();
        claims.push({ statement: `The record gives ${type.replace("_", " ")} as "${text}".`, type, subject: "record", value: text, sub_questions: sqs, quotes: [{ passage: label!, text }] });
      }
      if (blocks[0]) claims.push({ statement: "The record says it was made in Rome.", type: "place_made", subject: "record", value: "Rome", sub_questions: sqs, quotes: [{ passage: blocks[0][1]!, text: "made in Rome" }] });
      return Promise.resolve(JSON.stringify({ claims }));
    }
    if (req.task === "verify") {
      const ids = [...req.user.matchAll(/^Claim (k\d+):/gm)].map((m) => m[1]);
      return Promise.resolve(JSON.stringify({ results: ids.map((id) => ({ id, verdict: "supported" })) }));
    }
    if (req.task === "synthesize") {
      const ids = [...new Set([...req.user.matchAll(/^(c\d+) \[/gm)].map((m) => m[1]!))];
      return Promise.resolve(JSON.stringify({ lines: [{ text: "Each record states its own details; see the quotes.", claims: ids.slice(0, 2) }], disagreements: [] }));
    }
    return Promise.reject(new Error(`unexpected task ${req.task}`));
  });
}

async function fullRun() {
  const dir = tempDir();
  const config = parseConfig({
    CONTACT_EMAIL: "researcher@example.org",
    RUNS_DIR: join(dir, "runs"),
    EXPORTS_DIR: join(dir, "exports"),
    CACHE_DIR: join(dir, "cache"),
    SUPABASE_URL: "",
    TOP_N_PER_SUBQUERY: "3",
  });
  const { client, fetch } = makeClient(routes());
  const registry = new AdapterRegistry(createAdapters(client, config).filter((a) => ["met", "vam"].includes(a.id)));
  const outside = () => Promise.reject(new Error("no network in this test"));
  let report = "";
  let status = "";
  const code = await runCli(["--source", VICTORY], {
    config,
    registry,
    catalog,
    llm: scriptedLlm(),
    fetchImpl: outside,
    write: (t) => (report += t),
    status: (t) => (status += t),
  });
  const runFile = readdirSync(config.RUNS_DIR)[0]!;
  const result = JSON.parse(readFileSync(join(config.RUNS_DIR, runFile), "utf8")) as RunResult;
  return { code, report, status, result, config, fetch };
}

describe("full run", () => {
  it("prints a report with every section and saves the run as JSON", async () => {
    const { code, report, status, result, config } = await fullRun();
    expect(code).toBe(0);
    for (const h of ["## Findings", "## Conflicts", "## Sources", "## Gaps"]) expect(report).toContain(h);
    expect(report).not.toContain("\u2014");
    expect(existsSync(join(config.RUNS_DIR, `${result.run.id}.json`))).toBe(true);
    expect(status).toContain("Supabase is not configured");
    expect(result.claims.length).toBeGreaterThan(0);
  });

  it("reports only claims whose quotes are exact substrings of stored passages", async () => {
    const { result, report } = await fullRun();
    expect(findProvenanceViolations(result.claims, result.passages)).toEqual([]);
    expect(result.claims.some((c) => c.quotes.some((q) => q.text === "made in Rome"))).toBe(false);
    expect(result.gaps.some((g) => g.kind === "dropped_claim")).toBe(true);
    for (const c of result.claims) for (const q of c.quotes) expect(report).toContain(`"${q.text.split(/\r?\n/)[0]}`);
  });

  it("keeps the catalog object's own date as quoted", async () => {
    const { result } = await fullRun();
    const date = result.claims.find((c) => c.type === "date" && c.record_id?.startsWith("met:407178"));
    expect(date?.value).toBe("1540 after");
  });

  it("records searches that found nothing as gaps instead of failing", async () => {
    const { result } = await fullRun();
    expect(result.gaps.some((g) => g.source_id === "met" && (g.kind === "source_error" || g.kind === "no_results"))).toBe(true);
  });

  it("writes a catalog review file that proposes changes without applying them", async () => {
    const { result, config } = await fullRun();
    const review = JSON.parse(readFileSync(join(config.EXPORTS_DIR, `${result.run.id}.review.json`), "utf8")) as ReviewExport;
    expect(review.applied).toBe(false);
    expect(review.catalog_source_id).toBe(VICTORY);
    const quotes = new Set(result.claims.flatMap((c) => c.quotes.map((q) => q.text)));
    for (const c of review.notes?.citations ?? []) expect(quotes.has(c.quote)).toBe(true);
    expect(review.notes?.proposed_text).toContain('"1540 after"');
    // The invented place was dropped, so there is no origin to propose.
    expect(review.origins).toEqual([]);
    for (const s of review.candidate_sources) {
      expect(s.status).toBe("to_read");
      expect(s.url).not.toBe(catalog.source(VICTORY)!.url);
    }
  });
});

describe("Supabase rows", () => {
  it("keep every reference inside the run, and every quote verbatim", async () => {
    const { result } = await fullRun();
    const rows = toRows(result);
    const records = new Set(rows.source_records!.map((r) => r.id));
    const passages = new Map(rows.passages!.map((p) => [p.id, p.text as string]));
    for (const p of rows.passages!) expect(records.has(p.record_id)).toBe(true);
    for (const c of rows.claims!) expect(c.record_id === null || records.has(c.record_id)).toBe(true);
    for (const q of rows.claim_quotes!) expect(passages.get(q.passage_id)).toContain(q.quote);
    for (const c of rows.claims!) expect(String(c.id).startsWith(`${result.run.id}:`)).toBe(true);
    for (const p of rows.passages!) expect((p.char_end as number) - (p.char_start as number)).toBe((p.text as string).length);
  });

  it("insert parents before children, and stop loudly on a database error", async () => {
    const { result } = await fullRun();
    const order: string[] = [];
    const ok: TableWriter = { from: (t) => ({ upsert: () => (order.push(t), Promise.resolve({ error: null })) }) };
    await saveRows(ok, toRows(result));
    expect(order.indexOf("runs")).toBeLessThan(order.indexOf("claims"));
    expect(order.indexOf("passages")).toBeLessThan(order.indexOf("claim_quotes"));
    const failing: TableWriter = { from: (t) => ({ upsert: () => Promise.resolve({ error: t === "claims" ? { message: "boom" } : null }) }) };
    await expect(saveRows(failing, toRows(result))).rejects.toThrow("claims");
  });
});

describe("catalog review helpers", () => {
  it("uses the catalog's era labels", () => {
    expect(catalogEra(1540, "1540 after")).toBe("Renaissance & Earlier (pre-1600)");
    expect(catalogEra(1765)).toBe("Rococo & Neoclassical (18th c.)");
    expect(catalogEra(undefined, "n.d.")).toBe("Undated & Other");
    expect(catalogEra(undefined, "late 17th century")).toBe("Baroque (17th c.)");
  });

  it("maps stated places to catalog country codes, and leaves unknown places alone", () => {
    expect(countryFor("Antwerp")?.code).toBe("056");
    expect(countryFor("Paris, France")?.code).toBe("250");
    expect(countryFor("Nuremberg")?.name).toBe("Germany");
    expect(countryFor("Atlantis")).toBeUndefined();
  });

  it("renders a thin run honestly", async () => {
    const { result } = await fullRun();
    const empty = renderReport({ ...result, claims: [], findings: [], conflicts: [], related: [] });
    expect(empty).toContain("No verified claims. See Gaps.");
    expect(empty).toContain("No source supports a verified claim.");
  });
});
