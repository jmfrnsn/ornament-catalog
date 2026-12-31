// Retrieval: every sub-question is sent to each source on its route, in
// parallel. The HTTP client already limits each host, so parallel here only
// overlaps different hosts. A failing source becomes a Gap, not a crash.
import type { AdapterRegistry } from "../adapters/registry.js";
import type { Gap, Plan, SourceRecord, SubQuery } from "../schemas.js";

export interface Retrieved {
  record: SourceRecord;
  /** Sub-questions that found this record. The seed record has none. */
  sub_question_ids: string[];
}

export interface RetrievalResult {
  records: Retrieved[];
  gaps: Gap[];
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function retrieve(plan: Plan, registry: AdapterRegistry, topN: number): Promise<RetrievalResult> {
  const gaps: Gap[] = [];
  const records: Retrieved[] = [];

  const seedAdapter = plan.seed ? registry.get(plan.seed.source_id) : undefined;
  const seedTask = plan.seed && seedAdapter?.lookup ? seedAdapter.lookup(plan.seed.external_id) : Promise.resolve(null);

  const jobs: Array<{ sq: SubQuery; sourceId: string }> = [];
  for (const sq of plan.sub_questions) {
    for (const sourceId of sq.route) {
      if (registry.get(sourceId)) jobs.push({ sq, sourceId });
      else {
        const manual = registry.manual.find((m) => m.id === sourceId);
        gaps.push({
          kind: manual ? "manual_import" : "source_error",
          message: manual ? `${manual.name} has no public API. Import results by hand.` : `No adapter registered for ${sourceId}`,
          source_id: sourceId,
          sub_question_id: sq.id,
        });
      }
    }
  }

  const [seedResult, results] = await Promise.all([
    Promise.allSettled([seedTask]).then((r) => r[0]),
    Promise.allSettled(jobs.map((j) => registry.get(j.sourceId)!.search(j.sq))),
  ]);

  if (plan.seed) {
    if (seedResult.status === "rejected") {
      gaps.push({ kind: "source_error", message: `Could not fetch the catalog object's own record: ${message(seedResult.reason)}`, source_id: plan.seed.source_id });
    } else if (seedResult.value) {
      records.push({ record: seedResult.value, sub_question_ids: [] });
    } else {
      gaps.push({ kind: "no_results", message: `The catalog object's own record (${plan.seed.external_id}) was not found`, source_id: plan.seed.source_id });
    }
  }

  results.forEach((result, i) => {
    const { sq, sourceId } = jobs[i]!;
    if (result.status === "rejected") {
      gaps.push({ kind: "source_error", message: message(result.reason), source_id: sourceId, sub_question_id: sq.id });
      return;
    }
    const top = result.value.slice(0, topN);
    if (top.length === 0) gaps.push({ kind: "no_results", message: `No results for: ${sq.keywords.join(", ")}`, source_id: sourceId, sub_question_id: sq.id });
    for (const record of top) records.push({ record, sub_question_ids: [sq.id] });
  });

  return { records, gaps };
}
