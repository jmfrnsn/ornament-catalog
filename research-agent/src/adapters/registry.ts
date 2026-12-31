import { MANUAL_IMPORT_SOURCES } from "./manual.js";
import type { ManualImportSource, SourceAdapter } from "./types.js";

/**
 * The only place the pipeline learns which sources exist. Adding CORE,
 * Semantic Scholar, or Unpaywall means writing one adapter file and adding
 * it to the list passed in here.
 */
export class AdapterRegistry {
  private readonly adapters = new Map<string, SourceAdapter>();

  constructor(adapters: SourceAdapter[] = [], readonly manual: ManualImportSource[] = MANUAL_IMPORT_SOURCES) {
    for (const a of adapters) this.register(a);
  }

  register(adapter: SourceAdapter): void {
    if (this.adapters.has(adapter.id)) throw new Error(`Duplicate adapter id: ${adapter.id}`);
    if (this.manual.some((m) => m.id === adapter.id)) {
      throw new Error(`${adapter.id} is a manual-import source and cannot be automated`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): SourceAdapter | undefined {
    return this.adapters.get(id);
  }

  ids(): string[] {
    return [...this.adapters.keys()];
  }

  describe(): Array<{ id: string; kind: string; automated: boolean }> {
    return [
      ...[...this.adapters.values()].map((a) => ({ id: a.id, kind: a.kind, automated: true })),
      ...this.manual.map((m) => ({ id: m.id, kind: m.kind, automated: false })),
    ];
  }
}
