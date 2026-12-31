// Records live API responses as test fixtures. Run sparingly: each call spends
// real provider budget. Usage: npm run record -- <source>
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { articArtworkUrl, buildArticSearchUrl } from "../src/adapters/museums/artic.js";
import { buildClevelandSearchUrl, clevelandArtworkUrl } from "../src/adapters/museums/cleveland.js";
import { buildMetSearchUrl, metObjectUrl } from "../src/adapters/museums/met.js";
import { buildRijksSearchUrls, rijksObjectUrl } from "../src/adapters/museums/rijksmuseum.js";
import { buildVamSearchUrl, vamObjectUrl } from "../src/adapters/museums/vam.js";
import { buildSearchUrl } from "../src/adapters/openalex.js";
import { buildGallicaSearchUrl, gallicaOccurrenceUrl, gallicaPageTextUrl, occurrenceViews } from "../src/adapters/archives/gallica.js";
import { buildIaLookupUrl, buildIaSearchUrl, iaDownloadUrl, iaMetadataUrl, ocrTextFile } from "../src/adapters/archives/internetarchive.js";
import { buildLocSearchUrl, newspaperFullTextUrl } from "../src/adapters/archives/loc.js";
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
    // Sebald Beham's palmette frieze; the Rijksmuseum holds another impression.
    { name: "artwork-95548", url: articArtworkUrl(95548), headers },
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

// Comparison museums. V&A O643988 is a Cornelis Bos grotesque panel whose record
// dates it 1550 while its inscription reads 1548. O633583 is from du Cerceau's
// Livre de grotesques, which the Met also holds (object-338721).
function vamSpecs(): FixtureSpec[] {
  const object = (sys: string): FixtureSpec => ({ name: `object-${sys}`, url: vamObjectUrl(sys) });
  return onlyFilter([
    object("O643988"),
    object("O633583"),
    {
      name: "search-grotesque-ornament",
      url: buildVamSearchUrl(MUSEUM_SEARCH, MUSEUM_PAGE),
      follow: (body) => (JSON.parse(body) as { records: Array<{ systemNumber: string }> }).records.map((r) => object(r.systemNumber)),
    },
  ]);
}

// Rijksmuseum 200485262 is a Sebald Beham palmette frieze; the catalog's
// Chicago 95548 is another impression. 200163916 is a Cornelis Bos print.
export const RIJKS_SEARCH = { keywords: ["palmet"], maker: "Sebald Beham" };

function rijksSpecs(): FixtureSpec[] {
  const object = (n: string): FixtureSpec => ({ name: `object-${n}`, url: rijksObjectUrl(n) });
  return onlyFilter([
    object("200485262"),
    object("200163916"),
    { name: "search-beham-palmet", url: buildRijksSearchUrls(RIJKS_SEARCH)[0]! },
  ]);
}

// Archives. Wildridge's "The grotesque in church art" (1899) has two scans on the
// Internet Archive, which the dedupe step should merge on title and year.
export const IA_SEARCH = { keywords: ["grotesque", "ornament"], date_range: { start: "1500", end: "1900" } };
export const IA_ITEM = "grotesqueinchurc00wildrich";
export const IA_SECOND_SCAN = "grotesqueinchurc00wild";

function internetarchiveSpecs(): FixtureSpec[] {
  return onlyFilter([
    { name: "search-grotesque-ornament", url: buildIaSearchUrl(IA_SEARCH, { perPage: 3 }) },
    { name: `lookup-${IA_ITEM}`, url: buildIaLookupUrl(IA_ITEM) },
    { name: `lookup-${IA_SECOND_SCAN}`, url: buildIaLookupUrl(IA_SECOND_SCAN) },
    {
      name: `metadata-${IA_ITEM}`,
      url: iaMetadataUrl(IA_ITEM),
      follow: (body) => {
        const file = ocrTextFile(JSON.parse(body) as Parameters<typeof ocrTextFile>[0], IA_ITEM);
        return file ? [{ name: `text-${IA_ITEM}`, url: iaDownloadUrl(IA_ITEM, file), expect: "text" }] : [];
      },
    },
  ]);
}

// Guilmard, "Les maîtres ornemanistes" (1880), a catalogue of ornament prints.
export const GALLICA_SEARCH = { keywords: ["maitres ornemanistes"] };
export const GALLICA_ARK = "bpt6k6122798r";
export const GALLICA_TERMS = ["Cornelis Floris"];

function gallicaSpecs(): FixtureSpec[] {
  return onlyFilter([
    { name: "search-maitres-ornemanistes", url: buildGallicaSearchUrl(GALLICA_SEARCH, { perPage: 3 }), expect: "xml" },
    {
      name: `occurrences-${GALLICA_ARK}`,
      url: gallicaOccurrenceUrl(GALLICA_ARK, GALLICA_TERMS),
      expect: "xml",
      follow: (body) =>
        occurrenceViews(body)
          .slice(0, 2)
          .map((v) => ({ name: `text-${GALLICA_ARK}-f${v}`, url: gallicaPageTextUrl(GALLICA_ARK, v), expect: "text" as const })),
    },
  ]);
}

// The silent-film smoke question, plus ornament searches for prints and books.
export const LOC_NEWSPAPER_SEARCH = { keywords: ["moving picture audience"], date_range: { start: "1908", end: "1912" } };
export const LOC_PHOTOS_SEARCH = { keywords: ["ornament design"] };
export const LOC_BOOKS_SEARCH = { keywords: ["ornament grotesque"] };

type LocResults = { results: Array<Record<string, unknown>> };

function locSpecs(): FixtureSpec[] {
  return onlyFilter([
    {
      name: "newspapers-moving-picture-audience",
      url: buildLocSearchUrl("/collections/chronicling-america/", LOC_NEWSPAPER_SEARCH, { perPage: 2 }),
      follow: (body) =>
        (JSON.parse(body) as LocResults).results.flatMap((r, i) => {
          const url = newspaperFullTextUrl(r);
          return url ? [{ name: `newspapers-fulltext-${i}`, url }] : [];
        }),
    },
    { name: "photos-ornament-design", url: buildLocSearchUrl("/photos/", LOC_PHOTOS_SEARCH, { perPage: 2 }) },
    {
      name: "books-ornament-grotesque",
      url: buildLocSearchUrl("/books/", LOC_BOOKS_SEARCH, { perPage: 2 }),
      follow: (body) => {
        const first = (JSON.parse(body) as { results: Array<{ resources?: Array<{ fulltext_derivative?: string }> }> }).results[0];
        const url = first?.resources?.[0]?.fulltext_derivative;
        return url ? [{ name: "books-fulltext-0", url }] : [];
      },
    },
  ]);
}

const SPECS: Record<string, () => FixtureSpec[]> = {
  internetarchive: internetarchiveSpecs,
  gallica: gallicaSpecs,
  loc: locSpecs,
  openalex: openalexSpecs,
  met: metSpecs,
  artic: articSpecs,
  cleveland: clevelandSpecs,
  vam: vamSpecs,
  rijksmuseum: rijksSpecs,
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
