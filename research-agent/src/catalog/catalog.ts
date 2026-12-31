// Read-only view of the ornament catalog's exported data. The agent never
// writes these files; proposed changes go to a review export instead.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const CatalogSource = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    creator: z.string().nullable(),
    year: z.string().nullable(),
    type: z.string(),
    era: z.string().nullable(),
    region: z.string().nullable(),
    url: z.string().url(),
    imageUrl: z.string().nullish(),
    status: z.string(),
    notes: z.string().nullable(),
  })
  .passthrough();
export type CatalogSource = z.infer<typeof CatalogSource>;

const SourcesFile = z.object({ schemaVersion: z.literal(1), sources: z.array(CatalogSource) }).passthrough();

/** A reviewed origin. `id` is the catalog source it belongs to. */
export const CatalogOrigin = z
  .object({
    id: z.string().min(1),
    countryCode: z.string(),
    country: z.string(),
    label: z.string(),
    basis: z.string(),
    note: z.string(),
    evidenceUrl: z.string().url(),
  })
  .passthrough();
export type CatalogOrigin = z.infer<typeof CatalogOrigin>;

export interface MuseumRef {
  adapterId: "met" | "artic" | "cleveland";
  /** What the adapter's lookup() takes: object id, or accession number for Cleveland. */
  externalId: string;
}

const MUSEUM_URLS: Array<{ adapterId: MuseumRef["adapterId"]; host: RegExp; path: RegExp }> = [
  { adapterId: "met", host: /(^|\.)metmuseum\.org$/, path: /^\/art\/collection\/search\/(\d+)\/?$/ },
  { adapterId: "artic", host: /(^|\.)artic\.edu$/, path: /^\/artworks\/(\d+)(\/[^/]*)?\/?$/ },
  { adapterId: "cleveland", host: /(^|\.)clevelandart\.org$/, path: /^\/art\/([\w.-]+)\/?$/ },
];

export function museumRef(url: string): MuseumRef | null {
  if (!URL.canParse(url)) return null;
  const { hostname, pathname } = new URL(url);
  for (const m of MUSEUM_URLS) {
    const id = m.host.test(hostname) ? pathname.match(m.path)?.[1] : undefined;
    if (id) return { adapterId: m.adapterId, externalId: decodeURIComponent(id) };
  }
  return null;
}

export class Catalog {
  private readonly byId: Map<string, CatalogSource>;
  private readonly originsById: Map<string, CatalogOrigin>;

  constructor(
    readonly sources: readonly CatalogSource[],
    readonly origins: readonly CatalogOrigin[],
  ) {
    this.byId = new Map(sources.map((s) => [s.id, s]));
    this.originsById = new Map(origins.map((o) => [o.id, o]));
  }

  source(id: string): CatalogSource | undefined {
    return this.byId.get(id);
  }

  origin(sourceId: string): CatalogOrigin | undefined {
    return this.originsById.get(sourceId);
  }

  museumRef(sourceId: string): MuseumRef | null {
    const s = this.byId.get(sourceId);
    return s ? museumRef(s.url) : null;
  }
}

export function parseCatalog(sourcesJson: unknown, originsJson: unknown): Catalog {
  const sources = SourcesFile.parse(sourcesJson).sources;
  const origins = z.array(CatalogOrigin).parse(originsJson);
  return new Catalog(sources, origins);
}

/** Reads sources.json and origins.json from the catalog's data directory. */
export function loadCatalog(dir: string): Catalog {
  const read = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown;
  try {
    return parseCatalog(read("sources.json"), read("origins.json"));
  } catch (err) {
    const detail = err instanceof z.ZodError
      ? err.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
      : err instanceof Error ? err.message : String(err);
    throw new Error(`Could not load the ornament catalog from ${dir}: ${detail}`, { cause: err });
  }
}
