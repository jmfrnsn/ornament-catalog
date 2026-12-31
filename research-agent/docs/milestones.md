# Milestones (revised for the ornament catalog)

The first plan was written for a general question (newspapers and silent-film audiences). The agent's real job is to research the ornament catalog, so the sources and stages below follow what the catalog holds.

## What the catalog holds

Checked against `data/ornaments/sources.json` and `data/ornaments/origins.json` on the `research-agent` branch:

- 63 sources, all museum objects: The Met (50), Cleveland Museum of Art (8) and the Art Institute of Chicago (5).
- Mostly European ornament prints, drawings and designs. By era bucket: Renaissance and earlier (19), Rococo and Neoclassical (19), 19th-century revival (18), Baroque (5), Modern (1) and undated (1).
- Dates are museum free text such as "1540 after", "ca. 1773/74", "1771 or before" and "n.d.".
- Many makers are anonymous, often with an "after" source, for example "Anonymous, Italian, 16th century", after Cornelis Bos.
- Region is empty for 41 sources. The 19 reviewed origins in `origins.json` all rest on artist nationality, and none has a museum-confirmed place of production (see `docs/geographic-index.md`).
- Every source is `to_read` with empty notes. The catalog's motif digester (`lib/ornaments/digester.ts`) falls back to the title when notes are empty, so it has no real text to work from.

So the questions that matter are about individual objects. When was it made, who made it or what it is after, and where? Do other impressions or other institutions agree? What do scholars and period books say? The agent's most useful output is quoted, cited text for those empty notes, plus origin evidence of the same kind `origins.json` already records.

## What changed

| Area | Before | Now |
| --- | --- | --- |
| Phase 1 sources | OpenAlex, loc.gov newspapers, arXiv | OpenAlex (done), the catalog's three museums, two comparison museums, and three digitized-book and newspaper libraries |
| arXiv | Milestone 4 | Moved to "later". Its papers are physics and computing preprints, with almost nothing on prints or ornament. |
| loc.gov | Newspapers only, Milestone 3 | Milestone 5, alongside Internet Archive and Gallica. Newspapers stay in scope for 19th-century reception. |
| Museum adapters | Open question | Milestone 3 (catalog museums) and Milestone 4 (V&A, Rijksmuseum) |
| Evidence unit | Text passages (page, section, OCR region, abstract, span) | Adds a `field` locator, so a museum record field such as `objectDate: "1540 after"` is quoted verbatim like any other passage |
| Dedupe | DOI, then title plus year | Unchanged for publications. Museum objects are matched only on institution plus object ID. Impressions held by different museums are linked, never merged, so their disagreements stay visible. |
| Conflict dimensions | date, attribution, number, interpretation | Adds `place` and `basis`, which separate place of production, artist nationality, culture and depicted site, matching the `basis` field in `origins.json` |
| Entry point | Free question only | Adds `--source <catalog id>`, which plans sub-questions from one catalog record |
| Output | Markdown report, Supabase, `runs/<id>.json` | Same, plus a review file of proposed notes, origin records and related objects in the catalog's own shapes |
| Milestone count | 7 | 8 |

Rules that stay as written: every quote must be an exact substring of a stored passage, conflicts are never reconciled, thin evidence means fewer claims, no scraping of sites without APIs, no piracy sources, and nothing is written to Notion or the catalog's data files automatically.

## Milestones

### 1. Scaffold, config, HTTP layer, migrations (done)

Committed. Covers config, the HTTP client with cache, per-host rate limits, robots handling and backoff, the schemas, the provenance check, and the Supabase migrations.

### 2. OpenAlex adapter (done)

Committed, with recorded fixtures. 70 tests pass.

### 3. Catalog museums: The Met, Cleveland and the Art Institute of Chicago (done)

Committed, with recorded fixtures. 99 tests pass. Two changes from the plan below: the Met's old search endpoint was retired in October 2026, so the adapter uses the paginated `v1.1/search`, and adapters gained an optional `lookup()` for a known object ID, which `--source` will use in milestone 6.

- Add a read-only catalog loader for `sources.json` and `origins.json`. It maps a catalog ID to its museum object URL, and it never writes to either file.
- Add one adapter per museum. Each returns the object record and quotes its date, maker, culture or nationality, place fields, medium, inscriptions, credit line and description. Each quote gets a `field` locator.
- Keep rights and image fields (`isPublicDomain` at the Met, `cc0` at Cleveland, `is_public_domain` at Chicago) so the export never proposes an image the museum doesn't mark as open.
- Add host policies. Chicago allows 60 requests a minute and asks for an `AIC-User-Agent` header ([summary of museum API limits](https://cat1060.github.io/museum-collection-apis/)). The Met allows 80 a second, but the agent stays well under that. Cleveland publishes no limit, so it gets the conservative default.
- Record fixtures from objects already in the catalog: Met 407178 and 407171 (Italian 16th century, after Massys and Bos), Chicago 108932 (Paul Flindt) and Cleveland 1992.35 (Mucha).
- Done when each adapter's tests pass on fixtures, field quotes match the stored record text exactly, and a schema test covers the `field` locator.

### 4. Comparison museums: V&A and Rijksmuseum (done)

Committed, with recorded fixtures. 115 tests pass. The pair in the fixtures is the catalog's Chicago 95548 (Sebald Beham, "Ornament with a Palmette") and Rijksmuseum RP-P-OB-8092 ("Fries met een palmet tussen bladranken"), linked on maker and title and dated differently ("n.d." and "1510 - 1550"). Two changes from the plan below: the Rijksmuseum search matches one word per field, so sub-queries gained an optional `maker`, and links also form on a shared catalogue raisonné number.

- These two hold large print rooms with other impressions of the same designs. That is how date and attribution disagreements surface.
- V&A Collections API v2 needs no key. Its terms ask for at most one request a second and 3,000 a day, and they forbid caching responses for more than four weeks ([V&A API terms, section 9](https://www.vam.ac.uk/info/va-websites-terms-conditions)). The cache gets a per-host TTL cap to enforce that.
- The Rijksmuseum Search API and Linked Data resolver need no key, and the old key-based API is retired ([Rijksmuseum search tutorial](https://data.rijksmuseum.nl/tutorials/search/), [legacy API shutdown](https://theartofinformation.org/2025/11/28/out-with-the-old-in-with-the-new-legacy-api-shutdown-marks-completion-of-2024-transition/)). Records are Linked Art JSON-LD, so this adapter flattens them before quoting.
- Add a "related impressions" link between records at different institutions that share a maker and design source. Nothing is merged.
- Cooper Hewitt (through the Smithsonian Open Access API) and Europeana need free keys, so they become optional one-file adapters after this milestone.
- Done when fixtures include at least one design that another museum also holds, and a test shows the two records stay separate but linked.

### 5. Digitized books, prints and newspapers: Internet Archive, Gallica, loc.gov (done)

Committed, with recorded fixtures. 133 tests pass. Changes from the plan below: Gallica's APIs moved to the `openapi.bnf.fr` gateway, and the old endpoints block automated clients, so the adapter uses the gateway. loc.gov is three adapters (`loc-newspapers`, `loc-photos`, `loc-books`) on one shared base, and its slow searches got a longer per-host timeout. The Internet Archive's beta full-text search is not used at all.

- Internet Archive: the metadata search plus the item's OCR text for digitized pattern books and ornament handbooks ([search API notes](https://archive.org/help/aboutsearch.htm)). Full-text search is in beta, so the adapter treats its failures as soft errors.
- Gallica (BnF): SRU search for French prints and books, plus OCR text. Its published quota is 10 SRU requests a minute per IP, under a 150-a-minute ceiling shared across Gallica's APIs ([BnF Gallica search API](https://api.bnf.fr/fr/rechercher-des-documents-dans-gallica)).
- loc.gov: the newspaper search from the original plan (loc.gov JSON API only), extended to the Prints and Photographs and digitized book collections.
- All OCR text is kept exactly as stored and flagged `is_ocr`.
- Done when each adapter has fixtures, OCR passages carry the flag, and the newspaper path still passes the original silent-film smoke test.

### 6. Plan, retrieve, dedupe (done)

Committed. 157 tests pass. Changes from the plan below: catalog plans use fixed rules rather than the LLM, so `--dry-run --source` needs no model and no network. Both an OpenAI-compatible provider and Anthropic landed, using plain `fetch`. Source failures become Gaps instead of stopping the run.


- Planning works from either a free question or `--source <catalog id>`. A catalog record yields 3 to 8 sub-questions about date, maker or design source, place, other impressions, scholarship, and period publications. Each one is routed to museum, library or scholarly sources.
- Same planning rules as before: retry once on invalid output, then fail loudly.
- Retrieval runs in parallel within each host's limits.
- Dedupe publications by DOI, then by normalized title plus year. Museum objects match only on institution plus object ID. Related impressions stay separate records, each with all of its source links.
- This milestone wires the first real LLM provider into `llm.ts`. `MockLlm` stays the test default.
- Done when `--dry-run --source <id>` prints routes with no network calls, and the dedupe tests cover the "Movie-Struck Girls" year split and the cross-museum impression case.

### 7. Extract, synthesize, verify, conflicts (done)

Committed. 177 tests pass. Changes from the plan below: the model drafts claims one record at a time, verification runs before synthesis, and synthesis writes short per-sub-question summaries from verified claims, each seeing only cited passages. Conflicts are detected by code, except interpretation conflicts, which come from synthesis and must cite claims from two records.


- Extraction pulls the top passages per sub-question: record fields, abstracts, and OCR pages flagged as possibly containing errors.
- Synthesis writes claims only from the supplied passages. Each claim cites passage IDs, and synthesis never sees passages the claim doesn't cite.
- Verification is a separate step. Besides checking quotes, it treats claim type strictly. A nationality field such as "Anonymous, French" cannot support a claim about where the object was made, and a depicted or subject site cannot support a production place. Claims that fail are downgraded or dropped.
- Conflicts are recorded along date, attribution, place, basis, number and interpretation, and never reconciled. An example would be two impressions dated differently by two museums.
- Done when the verbatim-quote test and the place-versus-nationality test both pass.

### 8. CLI, report, catalog export, end-to-end test (done)

- `cli.ts "<question>"` and `cli.ts --source <id>` print Markdown with Findings, Conflicts, Sources and Gaps. Each claim shows its source and verbatim quote. Runs are saved to Supabase and exported as `runs/<run_id>.json`.
- Add `exports/<run_id>.review.json` for review, never applied automatically. It holds:
  - proposed `notes` text built only from quoted passages with citations, so the motif digester has real text instead of a title;
  - proposed `origins.json` records (`countryCode`, `basis`, `note`, `evidenceUrl`), proposed only when a source states a place;
  - related objects as candidate rows in the catalog's `Source` shape. Era is derived from the stated date using the catalog's own era rules and marked as derived. Region and image are filled only when the source states them and the image is marked open.
- Add an end-to-end test with mocked LLM and HTTP. Update the README with setup, adding an adapter, and known limitations.

## Definition of done

`npm test` passes and `npm run lint` is clean inside `research-agent/`. Two sample runs:

1. `--source` on one of the Met's "Anonymous, Italian, 16th century" prints after Cornelis Bos. Expected: at least one archival claim quoting a museum record field, at least one scholarly claim, plus the Sources and Gaps sections. A date or attribution conflict is reported if another impression disagrees.
2. The original question, "How did newspapers describe early silent-film audiences, and what do scholars say about that coverage?", kept as a smoke test for the newspaper and OpenAlex path.

## Later (one file each)

arXiv, CORE, Semantic Scholar, Unpaywall, Cooper Hewitt (Smithsonian Open Access key), Europeana (free key) and Harvard Art Museums (key, non-commercial terms). JSTOR, WorldCat, Artstor and Elicit stay "manual import" stubs.

## Still open

- Storage: the recommendation is still Supabase for research runs, with the catalog importing only candidates you have reviewed.
