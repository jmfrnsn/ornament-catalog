import type { ManualImportSource } from "./types.js";

// Never automated: no public API we are permitted to use. Import exports by hand.
export const MANUAL_IMPORT_SOURCES: ManualImportSource[] = [
  {
    id: "jstor",
    name: "JSTOR",
    kind: "scholarly",
    status: "manual import",
    reason: "No public search API; terms prohibit automated access.",
    homepage: "https://www.jstor.org",
  },
  {
    id: "worldcat",
    name: "WorldCat",
    kind: "archival",
    status: "manual import",
    reason: "Search API requires an OCLC institutional agreement.",
    homepage: "https://search.worldcat.org",
  },
  {
    id: "artstor",
    name: "Artstor (on JSTOR)",
    kind: "archival",
    status: "manual import",
    reason: "No public API; covered by JSTOR terms.",
    homepage: "https://www.jstor.org/site/artstor/",
  },
  {
    id: "elicit",
    name: "Elicit",
    kind: "scholarly",
    status: "manual import",
    reason: "No public API for search results; export manually.",
    homepage: "https://elicit.com",
  },
];
