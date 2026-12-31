// Records live API responses as test fixtures. Run sparingly: each call spends
// real provider budget. Usage: npm run record -- openalex
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildSearchUrl } from "../src/adapters/openalex.js";
import { loadConfig, secretValues } from "../src/config.js";
import { HttpClient } from "../src/http/client.js";
import { configureLogging, redact } from "../src/log.js";

interface FixtureSpec {
  name: string;
  url: string;
  headers?: Record<string, string>;
  expect?: "json" | "xml" | "text";
}

const cfg = loadConfig();
configureLogging({ level: "info", secrets: secretValues(cfg) });
const http = new HttpClient({ config: cfg });

function openalexSpecs(): FixtureSpec[] {
  // Fixtures are recorded without a key or mailto so the URLs match what tests build.
  const opts = { perPage: 10 };
  const specs: FixtureSpec[] = [
    { name: "search-and-silent-film-audiences", url: buildSearchUrl(["silent film", "audiences"], opts) },
    // The strict form of this query matches nothing, which exercises the OR widening.
    { name: "search-and-narrow", url: buildSearchUrl(["nickelodeon", "hissing", "trade press", "Bijou"], opts) },
    { name: "search-or-narrow", url: buildSearchUrl(["nickelodeon", "hissing", "trade press", "Bijou"], opts, "OR") },
  ];
  const only = process.env.ONLY;
  return only ? specs.filter((s) => only.split(",").includes(s.name)) : specs;
}

const SPECS: Record<string, () => FixtureSpec[]> = { openalex: openalexSpecs };

async function main() {
  const target = process.argv[2];
  const specsFor = target ? SPECS[target] : undefined;
  if (!target || !specsFor) throw new Error(`Usage: record-fixtures <${Object.keys(SPECS).join("|")}>`);
  const dir = join("tests", "fixtures", target);
  await mkdir(dir, { recursive: true });
  for (const spec of specsFor()) {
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
  }
}

main().catch((err: unknown) => {
  console.error(redact(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
