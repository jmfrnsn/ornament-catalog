# provenance-agent

A small research system that takes a natural-language question, routes sub-questions to scholarly and archival sources, and returns findings where every claim is tied to a verbatim, quoted source passage. Disagreements between sources are reported, never merged. Retrieval and extraction are automated. Interpretation is left to the reader.

It lives in the `ornament-catalog` repo as a standalone package: run every command from `research-agent/`. The catalog's site build, lint and type check ignore this folder. Research output stays here (`runs/` is gitignored) and never writes to the catalog or Notion; a later export step will produce candidate rows for review.

Status: milestone 3 of 8 (scaffold, the OpenAlex adapter, and adapters for the three museums the catalog draws from: the Met, the Art Institute of Chicago and the Cleveland Museum of Art). Comparison museums come next, then digitized books and newspapers, the pipeline stages, and the CLI with a catalog review export. See [`docs/milestones.md`](docs/milestones.md).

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

Runtime: `zod` only. Dev: `typescript`, `vitest`, `eslint` with `typescript-eslint` (for `npm run lint`), `@types/node`, and `tsx` (runs the TypeScript CLI without a build step). `@supabase/supabase-js` arrives with the storage step.

## Differences from the spec, per live docs (checked December 2026)

- loc.gov JSON API: 20 requests per minute, and exceeding it blocks the client for 1 hour. Its robots.txt also sets `Crawl-delay: 5`, so requests to www.loc.gov are spaced 5 seconds apart. Under heavy load it may return a 200 HTML CAPTCHA page; the client treats that as a soft rate limit and backs off.
- OpenAlex: now meters usage as a daily dollar budget (about $0.10 per day per network without a key, $1 with a free key). The keyless budget is shared by everyone on your IP address, so on shared or cloud networks it may already be spent; set `OPENALEX_API_KEY`. The key is sent as `Authorization: Bearer`, which the docs support alongside `api_key=`. Search requests cost $1 per 1,000; the adapter makes one per sub-query, or two when it has to widen.
- OpenAlex `mailto`: the polite pool was retired in February 2026. Without a key, a real address in `mailto` now also draws on a shared $1 daily budget for that address and can cause 429s. So `OPENALEX_MAILTO` is opt-in and only sent when no key is set.
- The Met: `/public/collection/v1/search` was retired on October 1, 2026, and now answers with a pointer to `/public/collection/v1.1/search`. That endpoint takes the same filters plus `offset` and `limit` (default 100, max 500), so the adapter asks for one page instead of every matching ID. `collectionapi.metmuseum.org` has no robots.txt (404), which RFC 9309 treats as no restrictions; the published limit is 80 requests a second ([metmuseum.github.io](https://metmuseum.github.io/)).
- Art Institute of Chicago: anonymous use is throttled to 60 requests a minute, and the docs ask for an `AIC-User-Agent` header with a project name and contact email ([api.artic.edu/docs](https://api.artic.edu/docs/)). The adapter sends the same string as `User-Agent`. Responses license `description` as CC-BY 4.0 and everything else as CC0; that notice is kept on each record's `rights.note`.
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

`src/adapters/museums/` has one file per museum (`met.ts`, `artic.ts`, `cleveland.ts`) and shared helpers in `fields.ts`. Each adapter has `search()` for keyword queries and an optional `lookup()` (added to `SourceAdapter`) for a known object.

- Every passage quotes one named field of the museum record, with a `field` locator giving its path, e.g. `objectDate` or `constituents[1].name (role: Artist)`. Short fields are quoted whole. Fields over 800 characters are cut around the search terms, like abstracts.
- Values are kept exactly as published, including the museum's own bracketed notes in inscriptions. The one change: HTML in prose and citation fields has its tags removed and entities decoded, and the locator says "HTML tags removed". Tests check every passage against the raw field it names.
- `date_text` is the museum's display date ("1540 after", "n.d.", "ca. 1545–60"). `date` comes from the museum's begin and end years, which can be wider than the display date or, at Chicago, filled from the artist's active years when the work is undated. Both are kept.
- `place_text` comes only from fields that state where a work was made: the Met's city, state, country and region (joined most specific first), and Chicago's `place_of_origin`. Nationality and Cleveland's `culture` ("Italy", "Czechoslovakia, 20th century") are quoted under their own names and never used as a place.
- `rights` keeps the museum's own field and value (`isPublicDomain: true`, `share_license_status: CC0`, `is_public_domain: true`). `image_url` is set only when that field marks the object as open, so a restricted image is never proposed.
- A sub-query's date range is sent as each museum's year filter. Its place is not sent, because most of these prints leave the geography fields empty and a place filter would drop them.
- Cleveland treats a multiword `q` as AND and returns few results; widening is left to the retrieve stage in milestone 6.

Fixtures in `tests/fixtures/{met,artic,cleveland}/` were recorded with `npm run record -- <museum>` from catalog objects (Met 407171 and 407178, Chicago 108932, Cleveland 1992.35 and 1952.291) and one 1500 to 1600 "grotesque ornament" search per museum. A Met search fixture records the objects it lists, too.

## Sources

Automated: OpenAlex (milestone 2), and the Met, the Art Institute of Chicago and the Cleveland Museum of Art (milestone 3). Planned: the V&A and Rijksmuseum, then the Internet Archive, Gallica and loc.gov (loc.gov API only; the legacy chroniclingamerica.loc.gov API was retired in 2025). See `docs/milestones.md`.

Marked "manual import" and never automated: JSTOR, WorldCat, Artstor, Elicit (`src/adapters/manual.ts`).
