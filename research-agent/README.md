# provenance-agent

A small research system that takes a natural-language question, routes sub-questions to scholarly and archival sources, and returns findings where every claim is tied to a verbatim, quoted source passage. Disagreements between sources are reported, never merged. Retrieval and extraction are automated. Interpretation is left to the reader.

It lives in the `ornament-catalog` repo as a standalone package: run every command from `research-agent/`. The catalog's site build, lint and type check ignore this folder. Research output stays here (`runs/` is gitignored) and never writes to the catalog or Notion. A `--source` run also writes a review file of proposed catalog changes, which a person applies by hand or not at all.

Status: milestone 8 of 8, all done, plus a no-key mode for catalog entries: adapters for OpenAlex, five museums and three archives, then planning, retrieval, dedupe, extraction, verification, synthesis and conflicts, then the full CLI, storage and the catalog review export. See [`docs/milestones.md`](docs/milestones.md).

## Setup

Requires Node 20.12 or newer (for `process.loadEnvFile`).

```sh
npm install
cp .env.example .env      # set CONTACT_EMAIL at minimum
npm test
npm run lint
```

### Supabase

The schema lives in `supabase/migrations/`. Apply it with the Supabase CLI (`supabase db push`) or any Postgres client (`psql "$DATABASE_URL" -f supabase/migrations/20261230000000_init.sql`). Row level security is on for every table with no policies, so only the service role key can read or write. When `SUPABASE_URL` is empty, runs are saved only to `runs/<run_id>.json`.

The database enforces the core rule a second time: a trigger rejects any quote that is not an exact substring of its passage, and quoted passages cannot be edited.

## HTTP layer

Every source request goes through `src/http/client.ts`:

- A descriptive User-Agent with the contact email from config.
- An on-disk cache keyed by request URL, with a TTL (`CACHE_TTL_HOURS`). API keys travel in headers, never the URL, so cache files hold no secrets.
- Per-host rate limits (`src/http/policies.ts`), tightened further by any robots.txt `Crawl-delay`.
- robots.txt checks per RFC 9309. A missing file (4xx) allows all; an unreachable one (5xx or network error) disallows all.
- Exponential backoff with full jitter on 429, 5xx, and network errors, honoring `Retry-After`, with a hard cap on retries (`HTTP_MAX_RETRIES`, ceiling 6). A `Retry-After` over 5 minutes fails the request instead of stalling the run.
- A host blocklist for piracy sources, checked before any network call.

## Dependencies

Runtime: `zod`, and `@supabase/supabase-js` for saving runs (the official client; it is only created when `SUPABASE_URL` is set). Dev: `typescript`, `vitest`, `eslint` with `typescript-eslint` (for `npm run lint`), `@types/node`, and `tsx` (runs the TypeScript CLI without a build step). LLM providers use plain `fetch`, so there is no model SDK dependency.

## Differences from the spec, per live docs (checked December 2026)

- loc.gov JSON API: 20 requests per minute, and exceeding it blocks the client for 1 hour. Its robots.txt also sets `Crawl-delay: 5`, so requests to www.loc.gov are spaced 5 seconds apart. Under heavy load it may return a 200 HTML CAPTCHA page; the client treats that as a soft rate limit and backs off.
- OpenAlex: now meters usage as a daily dollar budget (about $0.10 per day per network without a key, $1 with a free key). The keyless budget is shared by everyone on your IP address, so on shared or cloud networks it may already be spent; set `OPENALEX_API_KEY`. The key is sent as `Authorization: Bearer`, which the docs support alongside `api_key=`. Search requests cost $1 per 1,000; the adapter makes one per sub-query, or two when it has to widen.
- OpenAlex `mailto`: the polite pool was retired in February 2026. Without a key, a real address in `mailto` now also draws on a shared $1 daily budget for that address and can cause 429s. So `OPENALEX_MAILTO` is opt-in and only sent when no key is set.
- The Met: `/public/collection/v1/search` was retired on October 1, 2026, and now answers with a pointer to `/public/collection/v1.1/search`. That endpoint takes the same filters plus `offset` and `limit` (default 100, max 500), so the adapter asks for one page instead of every matching ID. `collectionapi.metmuseum.org` has no robots.txt (404), which RFC 9309 treats as no restrictions; the published limit is 80 requests a second ([metmuseum.github.io](https://metmuseum.github.io/)).
- Art Institute of Chicago: anonymous use is throttled to 60 requests a minute, and the docs ask for an `AIC-User-Agent` header with a project name and contact email ([api.artic.edu/docs](https://api.artic.edu/docs/)). The adapter sends the same string as `User-Agent`. Responses license `description` as CC-BY 4.0 and everything else as CC0; that notice is kept on each record's `rights.note`.
- V&A: the terms allow at most one request a second and 3,000 a day, and forbid caching responses for more than four weeks ([V&A terms, section 9](https://www.vam.ac.uk/info/va-websites-terms-conditions)). Host policies gained `maxCacheTtlMs`, and the client shortens any cache TTL to it. The daily cap is not enforced in code; a run makes a few dozen V&A requests at most.
- Rijksmuseum: the key-based API is retired. The Search API (`data.rijksmuseum.nl/search/collection`) has no free-text parameter. It matches one word per field (`creator`, `title`, `description` and others) and ANDs the fields, so "grotesk ornament" in one field finds nothing. Its `creationDate` wildcard also missed objects dated as ranges in testing, so the adapter sends no date filter. Titles and descriptions are mostly Dutch, so Dutch keywords find far more ([search tutorial](https://data.rijksmuseum.nl/tutorials/search/)).
- Gallica: the BnF moved its APIs to the `openapi.bnf.fr` gateway ([announcement](https://api.bnf.fr/fr/evolution-des-modalites-dacces-aux-api-de-gallica-0), [migration guide](https://api.bnf.fr/fr/migrer-vers-les-nouveaux-points-dacces-gallica)). The old `gallica.bnf.fr` endpoints, including its robots.txt, answer automated clients with a Cloudflare challenge, so the adapter uses only the gateway, which has no robots.txt (404). Quotas: 150 requests a minute per IP overall, 10 a minute for SRU search, 20 a minute for page text ([quotas](https://api.bnf.fr/fr/conditions-dutilisation-et-quotas-des-api-gallica)). One host serves all of them, so requests are spaced 6 seconds apart.
- loc.gov: collection searches routinely take 30 seconds or more, so host policies gained `timeoutMs` and www.loc.gov gets 90 seconds. `robots.txt` disallows `/search`, so the adapters use the collection and format endpoints (`/collections/chronicling-america/`, `/photos/`, `/books/`), which the JSON API docs also describe.
- loc.gov newspaper text: each page's JSON publishes its OCR as `fulltext_service`, a word-coordinates URL with `full_text=1`. Search results carry the same service's `word_coordinates_url`, so the adapter builds the full-text URL from that segment instead of fetching each page's JSON first. That saves one slow, rate-limited www.loc.gov request per page; the full-text host, tile.loc.gov, allows 150 a minute.
- Internet Archive: full-text search is still in beta, so the adapter uses only the metadata search, the metadata API and the item's plain OCR file. `possible-copyright-status` is the Archive's own estimate, so it is kept with `status: unknown` rather than read as public domain.
- arXiv: the API terms allow one request every 3 seconds on a single connection, but `export.arxiv.org/robots.txt` is `Disallow: /`. Its policy is marked `api-terms`, meaning the published API terms govern access to that host. `Crawl-delay` still applies, and arxiv.org pages (`/abs`, `/pdf`, `/html`) follow robots.txt fully, including its 15 second crawl delay.

## OpenAlex adapter

`src/adapters/openalex.ts`. Keywords from a sub-query are ANDed (multiword keywords become quoted phrases, at most 5). If that returns fewer than 3 works, it widens once with OR and appends the new hits. Retracted works are filtered out. A sub-query's date range and place describe the period under study, not when scholarship was published, so they are not applied as filters.

- Dates use `publication_date_precision`: OpenAlex pads a year-only date to January 1, and the adapter reports it as just the year.
- An arXiv copy listed in `ids.arxiv` is kept as a second source link so dedupe can merge it with arXiv results.
- Passages come from the abstract, which OpenAlex only ships as an inverted index (word to positions). The adapter rebuilds it by joining words with single spaces, so punctuation is kept but original spacing and line breaks are not. The locator says so. Passages are exact slices of that rebuilt text.
- A 429 with a long `Retry-After` (a spent daily budget) fails at once with a hint to set a key, rather than waiting up to an hour.

Known data quirk, seen in the recorded fixtures: OpenAlex can attach a book review's DOI and reviewer to the book itself ("Babel and Babylon" appears under an American Historical Review DOI with the reviewer listed as a co-author), and an "abstract" can be a table of contents. The adapter passes these through unchanged; the verify stage and the reader have to judge them.

Fixtures in `tests/fixtures/openalex/` are real responses recorded with `npm run record -- openalex`.

## Catalog and museum adapters

`src/catalog/catalog.ts` reads `../data/ornaments/sources.json` and `origins.json` (set `CATALOG_DIR` to move it). It is read only. `museumRef()` turns a catalog URL into an adapter ID and the ID that adapter's `lookup()` takes; every current catalog source resolves, and a test checks that against the real export.

`src/adapters/museums/` has one file per museum (`met.ts`, `artic.ts`, `cleveland.ts`, and the comparison museums `vam.ts` and `rijksmuseum.ts`) and shared helpers in `fields.ts`. Each adapter has `search()` for keyword queries and an optional `lookup()` (added to `SourceAdapter`) for a known object.

- Every passage quotes one named field of the museum record, with a `field` locator giving its path, e.g. `objectDate` or `constituents[1].name (role: Artist)`. Short fields are quoted whole. Fields over 800 characters are cut around the search terms, like abstracts.
- Values are kept exactly as published, including the museum's own bracketed notes in inscriptions. The one change: HTML in prose and citation fields has its tags removed and entities decoded, and the locator says "HTML tags removed". Tests check every passage against the raw field it names.
- `date_text` is the museum's display date ("1540 after", "n.d.", "ca. 1545–60"). `date` comes from the museum's begin and end years, which can be wider than the display date or, at Chicago, filled from the artist's active years when the work is undated. Both are kept.
- `place_text` comes only from fields that state where a work was made: the Met's city, state, country and region (joined most specific first), and Chicago's `place_of_origin`. Nationality and Cleveland's `culture` ("Italy", "Czechoslovakia, 20th century") are quoted under their own names and never used as a place.
- `rights` keeps the museum's own field and value (`isPublicDomain: true`, `share_license_status: CC0`, `is_public_domain: true`). `image_url` is set only when that field marks the object as open, so a restricted image is never proposed.
- A sub-query's date range is sent as each museum's year filter. Its place is not sent, because most of these prints leave the geography fields empty and a place filter would drop them.
- Cleveland treats a multiword `q` as AND and returns few results; widening is left to the retrieve stage in milestone 6.

Fixtures in `tests/fixtures/{met,artic,cleveland}/` were recorded with `npm run record -- <museum>` from catalog objects (Met 407171 and 407178, Chicago 108932, Cleveland 1992.35 and 1952.291) and one 1500 to 1600 "grotesque ornament" search per museum. A Met search fixture records the objects it lists, too.

## Comparison museums

`vam.ts` and `rijksmuseum.ts` add two print rooms that hold other impressions of the catalog's designs. Both follow the same field-quoting rules as the catalog museums.

- V&A: search lists summaries, so each hit is fetched in full from `/v2/museumobject/{systemNumber}`. Repeated fields keep their association as locator context, e.g. `placesOfOrigin[0].place.text (association: Published)`. That matters later: "Published in Antwerp" is a publication place, not a production place. V&A images carry "© Victoria and Albert Museum, London", so `rights` is `restricted` and no image is proposed.
- Rijksmuseum: records are Linked Art JSON-LD from `data.rijksmuseum.nl/{id}?_profile=la-framed`. The adapter quotes every text statement (`content` and `@value`) at its own JSON path, such as `produced_by.part[1].referred_to_by[1].content`, with the statement's language as context. It skips sort-order numbers, vocabulary labels and record-authoring dates. `creators` holds the production statement as written ("Hans Sebald Beham (mentioned on object)"). The image is kept only when its own rights statement is a public domain mark or CC0.
- Sub-queries gained an optional `maker`. The Rijksmuseum tries maker plus each title word, then maker alone, then title and description words, and stops at the first search with results (at most four requests).

`src/related.ts` links records at different institutions that may be impressions of one design. A link needs a shared catalogue number (Schéle, Bartsch, Berliner, Guilmard, Pauli or Jessen), or a shared maker plus a distinctive title word, allowing for language endings ("palmette" and "palmet"). A maker alone is never enough. Each link stores the verbatim text it rests on. The records themselves are never merged or edited, so a disagreement such as Chicago's "n.d." against the Rijksmuseum's "1510 - 1550" for the same Beham frieze stays visible. Links are saved to the `related_links` table (migration `20270102000000_related_impressions.sql`).

Fixtures in `tests/fixtures/{vam,rijksmuseum}/`: V&A O643988 (a Cornelis Bos panel the record dates 1550 while quoting a plate lettered 1548), V&A O633583 (du Cerceau's Livre de grotesques, also at the Met as 338721), Rijksmuseum 200485262 (a Beham palmette frieze, also in the catalog as Chicago 95548) and 200163916 (a Bos print), plus one search each.

## Archives: Internet Archive, Gallica, Library of Congress

`src/adapters/archives/` holds one file per archive and shared OCR helpers in `ocr.ts`. Each record's metadata is quoted field by field, as with the museums. Text from page scans is machine OCR: it is kept exactly as served, errors included, every passage has `is_ocr: true`, and its locator says "OCR, may contain recognition errors". A sub-query's date range becomes each archive's year filter.

- `internetarchive.ts`: `advancedsearch.php` for texts, `lookup()` for a known identifier, then the metadata API to find the item's `_djvu.txt` OCR file. That file has no page breaks, so passages are located by character range. Items marked dark or access-restricted, and private files, are never read.
- `gallica.ts`: SRU search (CQL), parsed with a small extractor for the Dublin Core fields rather than an XML library. For documents marked "Avec mode texte", the occurrence search finds which views mention the terms, and the plain text of up to two views is quoted. A view's `<escape><br/></escape>` markup is replaced with newlines, and the locator says so. Gallica matches terms loosely (accents, stems), so a hit view may not contain the exact words; then its opening is quoted and the locator says no term was found verbatim. `gallica all` is broad too: the fixture search for "maitres ornemanistes" ranks two Christine de Pizan manuscripts above Guilmard.
- `loc.ts`: three adapters on one base. `loc-newspapers` quotes a page's full OCR text. `loc-photos` (Prints and Photographs) quotes catalog fields only, and keeps `item.rights_advisory` verbatim as `rights`. `loc-books` quotes the digitized copy's OCR from `resources[0].fulltext_derivative`, located by page image, at most three passages per book. The search result's `description` for newspapers is a cut of the OCR, so it is not quoted as a field.
- `place_text` stays null for all three. A newspaper's city, a book's imprint and Gallica's `dc:publisher` say where something was published, not where an object was made.

Fixtures in `tests/fixtures/{internetarchive,gallica,loc}/`: the Internet Archive's two scans of Wildridge, "The grotesque in church art" (1899), which the dedupe step should merge on title and year; Guilmard, "Les maîtres ornemanistes" (1880) on Gallica with two OCR views; the silent-film smoke search ("moving picture audience", 1908 to 1912) with full text for two pages, including the Detroit Times of December 16, 1912; a Prints and Photographs search and a book search with its OCR.

## Planning, retrieval, dedupe

`src/pipeline/`. Try it with no network at all:

```sh
npm run cli -- --dry-run --source 160f6196-72d1-4bbe-977b-aa890f372f3e
```

- `plan.ts`: a free question goes to the LLM, which returns 3 to 8 sub-questions routed to registered source ids. Invalid output (bad JSON, unknown sources, too few or many sub-questions) is retried once with the validation error in the prompt, then the run fails with `PlanError`. `--source <catalog id>` uses fixed rules instead, with no LLM and no network: the holding museum's record (fetched directly by id), other impressions at all five museums, maker or design source, place of making or publication, scholarship, and period publications. Catalog date text becomes a search window only ("1540 after" searches 1540 to 1590), never a reported date. "Anonymous, ..." creators are not searched as makers.
- `retrieve.ts`: every sub-question goes to every source on its route at once; the HTTP client still spaces requests per host. Each source keeps its top `TOP_N_PER_SUBQUERY` results. A source that fails, finds nothing, or is manual-import only becomes an entry in Gaps rather than stopping the run.
- `dedupe.ts`: publications merge on DOI, then on normalized title (no accents, punctuation or case) plus year. A title with no year never merges. Museum objects and newspaper pages (adapters with `holds: "objects"`) merge only with the same record from the same source, so two impressions of one print stay two records. Merged records keep every source link and every member record.
- `src/adapters/index.ts` lists every automated adapter. Adding CORE, Semantic Scholar or Unpaywall is one adapter file plus one line there.

A live run of the plan above (December 2026) took about a minute: 62 records from 9 sources, 42 after dedupe. Title-word searches are loose in the archives, so many hits are off topic; the next milestone's verification step, not retrieval, decides what is evidence.

## Extract, verify, synthesize, conflicts

`src/pipeline/`, in run order:

1. `extract.ts`: each merged record's passages come from its own adapter. Records that never mention a search term are skipped before any model call (the catalog object's own record is always read), and at most `MAX_RECORDS_PER_RUN` records are read. The model then drafts claims from one record at a time, citing passage labels and quoting them. Each claim has a type (date, maker, design_source, place_made, place_published, number, other), a subject, and a value copied from its quote. Invalid output is retried once; then that record adds no claims and Gaps says so.
2. `verify.ts`, separate from drafting. Code first: each quote must be an exact substring of its passage. A quote that differs only in whitespace is replaced by the exact passage text it matches, so stored quotes are always cut from the source. A claimed value is kept only if it appears in a quote. A place of making cannot rest on a nationality or culture field, a maker's name ("Anonymous, Italian, 16th century"), or a depicted or subject place such as a title naming a site; those claims are dropped. A V&A place with `association: Published` becomes a place of publication. Claims resting only on OCR are capped at partial. Then the model grades each claim against only the passages that claim cites, one record per call: unsupported claims are dropped, partial ones downgraded, and an unreadable verdict leaves a claim at partial. Every drop is listed in Gaps.
3. `synthesize.ts`: a summary of up to 5 lines per sub-question, written from verified claims. The model sees each claim with only its own cited passages; passages no surviving claim cites are never sent. Each line lists the claims it restates, and any number in a line must appear in those claims, or the reply is rejected. A sub-question with zero or one claim gets no summary and a thin-evidence gap. The model may also list disagreements in how sources read the evidence; those become `interpretation` conflicts.
4. `conflicts.ts`: claims of the same type about the same subject, from different records, whose quoted values differ. Two museum records count as the same subject only when they are linked as related impressions. Dates compare by meaning ("ca. 1540" matches "1540", but "1540 after" does not), makers by name. Each conflict quotes every side and its source, and nothing is reconciled.

Migration `20270103000000_pipeline_fields.sql` adds the claim fields, the `place` and `basis` conflict dimensions, and `findings` and `gaps` tables.

## No-key mode

`LLM_PROVIDER=none` is the default, so catalog entries can be researched with no API keys at all. `src/pipeline/rules.ts` replaces the model steps:

- Only the five museums are searched, because their records are structured fields. Archives and OpenAlex return free text that needs a model to read, so those sub-questions get a `needs_model` gap instead (migration `20270104000000_needs_model_gap.sql`).
- Each claim is one museum field, quoted exactly and named: `The Met gives the date as "1540 after" (field: objectDate)`. Per museum: the Met's `objectDate` and `constituents` (a role or name with "after" becomes a design source), the V&A's `productionDates`, `placesOfOrigin` (place made, or place published when the association says Published) and `artistMakerPerson`, Chicago's `date_display` and the first line of `artist_display`, Cleveland's `creation_date` and `creators`, and the Rijksmuseum's English `timespan` and `produced_by` parts.
- The Met's city and country and Chicago's `place_of_origin` are kept as "other" and never treated as a place of production, so they never produce an `origins.json` proposal. Cleveland's culture field (a nationality) is not read at all.
- Without a model nothing else checks relevance, so a search result is read only when its title shares at least two content words with the search or with the catalog entry's own title. Skipped results are counted in a gap.
- Verification still runs every exact-quote and claim-type check; only model grading is skipped. There are no summary lines, and conflicts still compare structured values.
- A free-text question needs a model and is refused with a pointer to `--source`.

Live check (December 30, 2026, no keys): the Victory grotesque entry (`160f6196-...`, Met 407178) took about 6 seconds and returned 22 claims from 6 records: the object itself, its sister sheet at the Met (407177, same "After Cornelis Massys" and "1540 after"), three Cornelis Bos grotesque panels at the Met, and a Floris design at the V&A. No conflicts, three proposed notes, no origins. The Paul Flindt "Ornamental design" entry at Chicago returned 15 claims from 5 Chicago ornament designs.

To get model extraction, synthesis and archive reading, set `LLM_PROVIDER` to `openai` or `anthropic` with a key. Any OpenAI-compatible endpoint works through `LLM_BASE_URL`, including Google's free Gemini tier (`https://generativelanguage.googleapis.com/v1beta/openai/`).

## Running it

Set `CONTACT_EMAIL` in `.env` (and `LLM_PROVIDER`, `LLM_MODEL` and `LLM_API_KEY` for model mode), then:

```sh
npm run cli -- "How did newspapers describe early silent-film audiences?"
npm run cli -- --source 160f6196-72d1-4bbe-977b-aa890f372f3e
npm run cli -- --dry-run --source 160f6196-72d1-4bbe-977b-aa890f372f3e   # plan only, no source requests
```

A run prints Markdown to stdout and status lines after it:

- Findings: per sub-question, the summary lines (each listing the claims it restates), then every verified claim with its confidence, its source number, and each quote verbatim with the field or page it came from. OCR passages say so.
- Conflicts: every disagreement, with the claims on each side. Nothing is reconciled. Possible impressions of the same design are listed separately, as links, never merged.
- Sources: only records a claim cites, with every source link (a merged record keeps all of them), DOI, and the rights field as the source states it.
- Gaps: failed or empty searches, manual-import sources, dropped claims (with the reason), and thin evidence. Repeated gaps print once with a count.

Every run is written to `RUNS_DIR/<run_id>.json` (the whole result: plan, records, passages, claims, findings, conflicts, links, gaps). When `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are set it is also saved to Supabase, parents before children (`src/storage.ts`). Claim and conflict ids are stored as `<run_id>:c1` because `c1` repeats across runs. A passage already in the database is never overwritten, and the verbatim trigger checks every stored quote again. Any database error stops the run with the table name and the database's message, never the key.

### Catalog review file

A `--source` run also writes `EXPORTS_DIR/<run_id>.review.json` (`src/export/review.ts`, `"applied": false`). Nothing in it touches `data/ornaments/`. It holds:

- `notes`: proposed notes text made only of quotes from verified claims on the catalog object's own record, each with its passage id and URL.
- `origins`: proposed `origins.json` records, only from a verified place of production or publication on the object's own record. The country comes from the stated place (city names included) using the catalog map's codes; a nationality never produces one. A place that matches no country gets `countryCode: null` and a note to review it. Belgium and the Netherlands are mapped, with a note that the catalog map has no region for them yet.
- `candidate_sources`: museum objects with verified claims that are not already in the catalog, in the catalog's `Source` shape with `status: "to_read"`. `era` uses a copy of the catalog's era rule from `scripts/source-met-ornaments.ts` and says it was derived. `region` is filled only from a verified place of making, and `imageUrl` only when the rights field is public domain or CC0. Possible impressions of the catalog object are marked as such.

## Adding an adapter

1. Add one file under `src/adapters/` that implements `SourceAdapter` (`src/adapters/types.ts`): `search(subQuery)` returns `SourceRecord`s and `fetchPassages(record, terms)` returns passages cut verbatim from the response. Set `holds: "objects"` if records are physical objects or pages that must never merge on title. Add `lookup(id)` if the source can fetch one record directly.
2. Add a rate-limit entry for its host in `src/http/policies.ts`.
3. Add one line to `createAdapters` in `src/adapters/index.ts`.
4. Record fixtures with `npm run record` and add a test next to the others.

The planner, retrieval, dedupe, extraction, verification and report pick it up from the registry with no other change.

## Known limitations

- Without a key, only catalog entries can be researched, only museums are read, and there are no summaries. Model mode is covered by tests with a scripted model and recorded responses, but has not been run live.
- No-key results are museum fields as stated. The title filter can still let a loosely related object through (a Mexican jar matched "Floral Designs and Floral Bands"); judging relevance is the reader's call.
- Claim quality depends on the model. Verification guarantees that every quote is exact and that claim types are honest about places, but it cannot catch a claim that quotes real text and still misreads it. That is the reader's call, by design.
- Conflicts compare structured values (dates, makers, places). Two sources that disagree only in prose are caught only if the synthesis step lists them as interpretation conflicts.
- Museum searches are keyword searches, so results for anonymous prints are loose. Only records that mention a search term are read, capped by `MAX_RECORDS_PER_RUN`.
- OpenAlex without a key has a small daily budget; when it runs out, scholarship shows up as a gap rather than an error.
- The database checks that a passage's length matches its character offsets. Postgres counts characters and JavaScript counts UTF-16 units, so a passage with characters outside the Basic Multilingual Plane (rare in these sources) would fail to save and stop the run loudly.
- Saving the same run twice to Supabase duplicates its quote and gap rows; runs are saved once, at the end.

## LLM providers

`src/llm.ts` is the only place model calls happen. `LLM_PROVIDER=openai` speaks the OpenAI chat completions format, so any compatible endpoint works through `LLM_BASE_URL`. `LLM_PROVIDER=anthropic` uses the Messages API. Both use plain `fetch` (no SDK), the same backoff with jitter on 429 and 5xx, and the same `HTTP_MAX_RETRIES` cap. Error messages are redacted and never include the key. Tests use `MockLlm`.

## Sources

Automated: OpenAlex (milestone 2), the Met, the Art Institute of Chicago and the Cleveland Museum of Art (milestone 3), the V&A and the Rijksmuseum (milestone 4), and the Internet Archive, Gallica, and loc.gov newspapers, prints and photographs, and books (milestone 5; loc.gov API only, as the legacy chroniclingamerica.loc.gov API was retired in 2025). See `docs/milestones.md`.

Marked "manual import" and never automated: JSTOR, WorldCat, Artstor, Elicit (`src/adapters/manual.ts`).
