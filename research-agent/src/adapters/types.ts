import type { Passage, SourceRecord, SubQuery } from "../schemas.js";

export interface SourceAdapter {
  id: string;
  kind: "scholarly" | "archival";
  /**
   * "objects": each record is one physical thing (a museum object, a newspaper page),
   * deduped only on its own source and id. Default "publications": deduped on DOI,
   * then title plus year.
   */
  holds?: "objects" | "publications";
  search(q: SubQuery): Promise<SourceRecord[]>;
  fetchPassages?(rec: SourceRecord, terms: string[]): Promise<Passage[]>;
  /** One record by the source's own id (a museum object number). Null when it does not exist. */
  lookup?(externalId: string): Promise<SourceRecord | null>;
}

/**
 * Sources with no public API we may use. They appear in routing and in the
 * Gaps section, but the pipeline never calls them; a person imports records by hand.
 */
export interface ManualImportSource {
  id: string;
  name: string;
  kind: "scholarly" | "archival";
  status: "manual import";
  reason: string;
  homepage: string;
}
