// Planning: a question becomes 3 to 8 routed sub-questions.
// Free questions go to the LLM. A catalog source gets a fixed, rule-based
// plan instead, so `--dry-run --source` needs no network at all.
import { z } from "zod";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { Catalog, CatalogSource } from "../catalog/catalog.js";
import { extractJson, type LlmClient } from "../llm.js";
import { log } from "../log.js";
import { Plan, SubQuery } from "../schemas.js";

export class PlanError extends Error {
  constructor(
    message: string,
    readonly attempts: string[],
  ) {
    super(message);
    this.name = "PlanError";
  }
}

/** One line per source for the planner prompt. Unknown ids still get listed by kind. */
const ROUTE_HINTS: Record<string, string> = {
  openalex: "scholarly articles and books (metadata and abstracts)",
  met: "The Met collection records (dates, makers, inscriptions)",
  artic: "Art Institute of Chicago collection records",
  cleveland: "Cleveland Museum of Art collection records",
  vam: "V&A collection records, including places of origin and publication",
  rijksmuseum: "Rijksmuseum records; titles are often Dutch, so Dutch keywords help",
  internetarchive: "digitized books and pattern books with OCR text",
  gallica: "BnF Gallica digitized books and periodicals, mostly French, OCR text",
  "loc-newspapers": "historic US newspapers (Chronicling America), OCR text",
  "loc-photos": "Library of Congress prints and photographs records",
  "loc-books": "Library of Congress digitized books with OCR text",
};

const PlannerOutput = z.object({
  sub_questions: z
    .array(
      z.object({
        text: z.string().min(1),
        route: z.array(z.string()).min(1),
        keywords: z.array(z.string().min(1)).min(1).max(6),
        date_range: z.object({ start: z.string(), end: z.string() }).optional(),
        place: z.string().min(1).optional(),
        maker: z.string().min(1).optional(),
      }),
    )
    .min(3)
    .max(8),
});

function plannerSystem(registry: AdapterRegistry): string {
  const sources = registry
    .describe()
    .filter((s) => s.automated)
    .map((s) => `- ${s.id} (${s.kind}): ${ROUTE_HINTS[s.id] ?? "no description"}`)
    .join("\n");
  return [
    "You split a research question about historical ornament, prints, or decorative art into 3 to 8 sub-questions.",
    "Each sub-question is routed to one or more of these sources, by id:",
    sources,
    "Keywords are short search terms (1 to 6 per sub-question). Use the source's language when it helps.",
    "Only add date_range (YYYY or YYYY-MM-DD), place, or maker when the question states them.",
    "Do not answer the question. Do not name works, citations, or URLs.",
    'Reply with JSON only: {"sub_questions":[{"text":"...","route":["..."],"keywords":["..."]}]}',
  ].join("\n");
}

function validatePlan(raw: string, registry: AdapterRegistry): SubQuery[] {
  const parsed = PlannerOutput.parse(extractJson(raw));
  const known = new Set(registry.ids());
  return parsed.sub_questions.map((sq, i) => {
    const unknown = sq.route.filter((r) => !known.has(r));
    if (unknown.length > 0) throw new Error(`sub-question ${i + 1} routes to unknown sources: ${unknown.join(", ")}`);
    return SubQuery.parse({ id: `sq${i + 1}`, ...sq, route: [...new Set(sq.route)] });
  });
}

/** Asks the LLM for a plan. Retries once with the validation error, then fails loudly. */
export async function planFromQuestion(llm: LlmClient, question: string, registry: AdapterRegistry): Promise<Plan> {
  const system = plannerSystem(registry);
  const attempts: string[] = [];
  let user = `Question: ${question}`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const reply = await llm.complete({ task: "plan", system, user, temperature: 0 });
    try {
      return Plan.parse({ question, mode: "question", sub_questions: validatePlan(reply, registry) });
    } catch (err) {
      const problem = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : String(err instanceof Error ? err.message : err);
      attempts.push(problem);
      log.warn("planner output invalid", { attempt, problem });
      user = `Question: ${question}\n\nYour previous reply was invalid: ${problem}\nReply again with JSON only, following the format exactly.`;
    }
  }
  throw new PlanError(`Planner returned invalid output twice: ${attempts.join(" | then: ")}`, attempts);
}

const STOPWORDS = new Set(
  "a an and the of with for from in on under over to by at or its his her their two three four large small design designs study studies sketch sketches recto verso".split(" "),
);
const MUSEUMS = ["met", "artic", "cleveland", "vam", "rijksmuseum"];
const SCHOLARSHIP = ["openalex"];
const PERIOD_PUBLICATIONS = ["internetarchive", "gallica", "loc-books"];
/** Late enough to include 19th-century pattern books and reprints of earlier designs. */
const PERIOD_PUBLICATIONS_END = 1929;

/** The creator as a searchable name, or undefined for "Anonymous, ..." creators. */
export function makerName(creator: string | null): string | undefined {
  if (!creator || /^anonymous\b/i.test(creator.trim())) return undefined;
  return creator.replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").trim() || undefined;
}

/** The distinctive words of a title, in order, without stopwords or duplicates. */
export function titleKeywords(title: string, max = 3): string[] {
  const words = title
    .replace(/\([^)]*\)/g, " ")
    .split(/[^\p{L}\p{N}'-]+/u)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w.toLowerCase()));
  return [...new Map(words.map((w) => [w.toLowerCase(), w])).values()].slice(0, max);
}

/**
 * A search window from the catalog's date text. It narrows searches only and
 * is never reported as a date. Life dates ("1501–56") are treated the same way.
 */
export function searchWindow(year: string | null): { start: number; end: number } | undefined {
  if (!year) return undefined;
  const centuries = [...year.matchAll(/(\d{1,2})(?:st|nd|rd|th)[\s–-]*(?:century)?/gi)].map((m) => Number(m[1]));
  const years = [...year.matchAll(/\b(1\d{3})(?:\s*[–/-]\s*(\d{1,4})\b)?/g)].flatMap((m) => {
    const first = Number(m[1]);
    if (!m[2]) return [first];
    const tail = m[2];
    return [first, tail.length === 4 ? Number(tail) : Number(String(first).slice(0, 4 - tail.length) + tail)];
  });
  if (years.length > 0) {
    let start = Math.min(...years);
    let end = Math.max(...years);
    if (/\bafter\b/i.test(year)) end += 50;
    else if (/\bbefore\b/i.test(year)) start -= 50;
    else if (start === end) {
      start -= 10;
      end += 10;
    }
    return { start, end };
  }
  if (centuries.length > 0) return { start: (Math.min(...centuries) - 1) * 100, end: Math.max(...centuries) * 100 - 1 };
  return undefined;
}

function routeTo(registry: AdapterRegistry, ids: string[]): string[] {
  return ids.filter((id) => registry.get(id));
}

/** A fixed plan for one catalog entry: what the record says, other impressions, maker, place, scholarship, period books. */
export function planFromSource(catalog: Catalog, sourceId: string, registry: AdapterRegistry): Plan {
  const source = catalog.source(sourceId);
  if (!source) throw new PlanError(`No catalog source with id ${sourceId}`, []);
  const ref = catalog.museumRef(sourceId);
  const subQuestions = sourceSubQuestions(source, ref?.adapterId, registry);
  if (subQuestions.length < 3) {
    throw new PlanError(`Only ${subQuestions.length} sub-questions have a registered source for ${sourceId}`, []);
  }
  return Plan.parse({
    question: `What do sources say about the date, maker, design source, and place of "${source.title}"?`,
    mode: "catalog_source",
    catalog_source_id: sourceId,
    seed: ref && registry.get(ref.adapterId) ? { source_id: ref.adapterId, external_id: ref.externalId } : undefined,
    sub_questions: subQuestions.map((sq, i) => ({ ...sq, id: `sq${i + 1}` })),
  });
}

function sourceSubQuestions(source: CatalogSource, holdingAdapter: string | undefined, registry: AdapterRegistry): Array<Omit<SubQuery, "id">> {
  const maker = makerName(source.creator);
  const words = titleKeywords(source.title);
  const window = searchWindow(source.year);
  const wide = window ? { start: String(window.start - 50), end: String(window.end + 50) } : undefined;
  const period = window ? { start: String(window.start), end: String(Math.max(window.end, PERIOD_PUBLICATIONS_END)) } : undefined;
  // Archives match loosely, so an anonymous work is searched by its subject word plus "ornament".
  const subject = maker ? [maker, ...words.slice(0, 1)] : [words[0] ?? source.title, "ornament"];
  const drafts: Array<Omit<SubQuery, "id">> = [
    {
      text: `What does the holding museum's record state about the date, maker, and place of "${source.title}"?`,
      route: routeTo(registry, holdingAdapter ? [holdingAdapter] : []),
      keywords: [source.title],
      maker,
    },
    {
      text: "Do other museums hold impressions or versions of this design, and how do they date and attribute them?",
      route: routeTo(registry, MUSEUMS),
      keywords: words.length > 0 ? words : [source.title],
      date_range: wide,
      maker,
    },
    {
      text: maker
        ? `What do sources say about ${maker} as the maker or designer, and about any design source the work follows?`
        : "Who made or designed this, and is it after a known design source?",
      route: routeTo(registry, [...SCHOLARSHIP, ...PERIOD_PUBLICATIONS]),
      keywords: subject.length > 0 ? subject : [source.title],
      maker,
    },
    {
      text: "Where was it made or published, as distinct from the maker's nationality or the place it depicts?",
      route: routeTo(registry, ["vam", "rijksmuseum", ...SCHOLARSHIP]),
      keywords: subject.length > 0 ? subject : [source.title],
      maker,
    },
    {
      text: "What does scholarship say about this kind of design and its dating?",
      route: routeTo(registry, SCHOLARSHIP),
      keywords: [...words.slice(0, 2), "ornament"],
    },
    {
      text: "Which period publications, pattern books, or catalogues reproduce or describe it?",
      route: routeTo(registry, PERIOD_PUBLICATIONS),
      keywords: subject.length > 0 ? subject : [source.title],
      date_range: period,
    },
  ];
  return drafts.filter((d) => d.route.length > 0).map((d) => Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined)) as Omit<SubQuery, "id">);
}
