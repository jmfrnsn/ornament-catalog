// Records live API responses as test fixtures. Run sparingly: each call spends
// real provider budget. Usage: npm run record -- <openalex|met|artic|cleveland>
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { articArtworkUrl, buildArticSearchUrl } from "../src/adapters/museums/artic.js";
import { buildClevelandSearchUrl, clevelandArtworkUrl } from "../src/adapters/museums/cleveland.js";
import { buildMetSearchUrl, metObjectUrl } from "../src/adapters/museums/met.js";
import { buildSearchUrl } from "../src/adapters/openalex.js";
import { loadConfig, secretValues } from "../src/config.js";
import { HttpClient } from "../src/http/client.js";
import { configureLogging, redact } from "../src/log.js";

interface FixtureSpec {
  name: string;
  url: string;
  headers?: Record<string, string>;
  expect?: "json" | "xml" | "text";
  /** More fixtures to record from this response, e.g. the objects a Met search lists. */
  follow?: (body: string) => FixtureSpec[];
}

const cfg = loadConfig();
configureLogging({ level: "info", secrets: secretValues(cfg) });
const http = new HttpClient({ config: cfg });

function onlyFilter(specs: FixtureSpec[]): FixtureSpec[] {
  const only = process.env.ONLY;
  return only ? specs.filter((s) => only.split(",").includes(s.name)) : specs;
}

function openalexSpecs(): FixtureSpec[] {
  // Fixtures are recorded without a key or mailto so the URLs match what tests build.
  const opts = { perPage: 10 };
  const specs: FixtureSpec[] = [
    { name: "search-and-silent-film-audiences", url: buildSearchUrl(["silent film", "audiences"], opts) },
    // The strict form of this query matches nothing, which exercises the OR widening.
    { name: "search-and-narrow", url: buildSearchUrl(["nickelodeon", "hissing", "trade press", "Bijou"], opts) },
    { name: "search-or-narrow", url: buildSearchUrl(["nickelodeon", "hissing", "trade press", "Bijou"], opts, "OR") },
  ];
  return onlyFilter(specs);
}

// Museum fixtures: catalog objects named in docs/milestones.md, plus one search each.
const MUSEUM_SEARCH = { keywords: ["grotesque", "ornament"], date_range: { start: "1500", end: "1600" } };
const MUSEUM_PAGE = { perPage: 3 };

function metSpecs(): FixtureSpec[] {
  const object = (id: string | number): FixtureSpec => ({ name: `object-${id}`, url: metObjectUrl(id) });
  return onlyFilter([
    object(407171),
    object(407178),
    {
      name: "search-grotesque-ornament",
      url: buildMetSearchUrl(MUSEUM_SEARCH, MUSEUM_PAGE),
      follow: (body) => ((JSON.parse(body) as { objectIDs: number[] | null }).objectIDs ?? []).map(object),
    },
  ]);
}

function articSpecs(): FixtureSpec[] {
  const headers = { "AIC-User-Agent": http.userAgent };
  return onlyFilter([
    { name: "artwork-108932", url: articArtworkUrl(108932), headers },
    { name: "search-grotesque-ornament", url: buildArticSearchUrl(MUSEUM_SEARCH, MUSEUM_PAGE), headers },
  ]);
}

function clevelandSpecs(): FixtureSpec[] {
  return onlyFilter([
    { name: "artwork-1992.35", url: clevelandArtworkUrl("1992.35") },
    { name: "artwork-1952.291", url: clevelandArtworkUrl("1952.291") },
    // Cleveland ANDs multiword queries, so one keyword keeps this search non-empty.
    { name: "search-grotesque", url: buildClevelandSearchUrl({ ...MUSEUM_SEARCH, keywords: ["grotesque"] }, MUSEUM_PAGE) },
  ]);
}

const SPECS: Record<string, () => FixtureSpec[]> = {
  openalex: openalexSpecs,
  met: metSpecs,
  artic: articSpecs,
  cleveland: clevelandSpecs,
};

async function main() {
  const target = process.argv[2];
  const specsFor = target ? SPECS[target] : undefined;
  if (!target || !specsFor) throw new Error(`Usage: record-fixtures <${Object.keys(SPECS).join("|")}>`);
  const dir = join("tests", "fixtures", target);
  await mkdir(dir, { recursive: true });
  const queue = specsFor();
  for (let spec = queue.shift(); spec; spec = queue.shift()) {
    const res = await http.get(spec.url, { expect: spec.expect ?? "json", headers: spec.headers, noCache: true });
    const fixture = {
      request_url: redact(spec.url),
      recorded_at: new Date().toISOString(),
      status: res.status,
      content_type: res.contentType,
      body: res.body,
    };
    await writeFile(join(dir, `${spec.name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
    console.error(`recorded ${spec.name} (${res.body.length} bytes)`);
    queue.push(...(spec.follow?.(res.body) ?? []));
  }
}

main().catch((err: unknown) => {
  console.error(redact(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
