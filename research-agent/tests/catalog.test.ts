import { describe, expect, it } from "vitest";
import { loadCatalog, museumRef, parseCatalog } from "../src/catalog/catalog.js";

// The real catalog export in this repository, read only.
const CATALOG_DIR = "../data/ornaments";

describe("museumRef", () => {
  it("maps catalog URLs to an adapter and the id its lookup takes", () => {
    expect(museumRef("https://www.metmuseum.org/art/collection/search/407171")).toEqual({ adapterId: "met", externalId: "407171" });
    expect(museumRef("https://www.artic.edu/artworks/108932")).toEqual({ adapterId: "artic", externalId: "108932" });
    expect(museumRef("https://www.artic.edu/artworks/108932/ornamental-design")).toEqual({ adapterId: "artic", externalId: "108932" });
    expect(museumRef("https://www.clevelandart.org/art/1992.35")).toEqual({ adapterId: "cleveland", externalId: "1992.35" });
  });

  it("returns null for other hosts and look-alike domains", () => {
    expect(museumRef("https://www.vam.ac.uk/item/O1/x")).toBeNull();
    expect(museumRef("https://metmuseum.org.example.com/art/collection/search/1")).toBeNull();
    expect(museumRef("not a url")).toBeNull();
  });
});

describe("the ornament catalog export", () => {
  const catalog = loadCatalog(CATALOG_DIR);

  it("resolves every catalog source to a museum adapter", () => {
    expect(catalog.sources.length).toBeGreaterThan(0);
    const unmapped = catalog.sources.filter((s) => museumRef(s.url) === null).map((s) => s.url);
    expect(unmapped).toEqual([]);
  });

  it("links every reviewed origin to a catalog source", () => {
    for (const o of catalog.origins) expect(catalog.source(o.id), o.id).toBeDefined();
  });

  it("finds a source's museum reference and origin by catalog id", () => {
    const withOrigin = catalog.origins[0]!;
    expect(catalog.origin(withOrigin.id)?.basis).toBe(withOrigin.basis);
    expect(catalog.museumRef(withOrigin.id)).not.toBeNull();
    expect(catalog.museumRef("no-such-id")).toBeNull();
  });
});

describe("parseCatalog", () => {
  it("rejects an unknown schema version instead of guessing", () => {
    expect(() => parseCatalog({ schemaVersion: 2, sources: [] }, [])).toThrow();
  });
});
