# provenance-agent

A small research system that takes a natural-language question, routes sub-questions to scholarly and archival sources, and returns findings where every claim is tied to a verbatim, quoted source passage. Disagreements between sources are reported, never merged. Retrieval and extraction are automated. Interpretation is left to the reader.

It lives in the `ornament-catalog` repo as a standalone package: run every command from `research-agent/`. The catalog's site build, lint and type check ignore this folder. Research output stays here (`runs/` is gitignored) and never writes to the catalog or Notion; a later export step will produce candidate rows for review.

Status: milestone 2 of 8 (scaffold plus the OpenAlex adapter). The plan was revised around the catalog's museum holdings: catalog museum adapters come next, then comparison museums, digitized books and newspapers, the pipeline stages, and the CLI with a catalog review export. See [`docs/milestones.md`](docs/milestones.md).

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
- arXiv: the API terms allow one request every 3 seconds on a single connection, but `export.arxiv.org/robots.txt` is `Disallow: /`. Its policy is marked `api-terms`, meaning the published API terms govern access to that host. `Crawl-delay` still applies, and arxiv.org pages (`/abs`, `/pdf`, `/html`) follow robots.txt fully, including its 15 second crawl delay.

## OpenAlex adapter

`src/adapters/openalex.ts`. Keywords from a sub-query are ANDed (multiword keywords become quoted phrases, at most 5). If that returns fewer than 3 works, it widens once with OR and appends the new hits. Retracted works are filtered out. A sub-query's date range and place describe the period under study, not when scholarship was published, so they are not applied as filters.

- Dates use `publication_date_precision`: OpenAlex pads a year-only date to January 1, and the adapter reports it as just the year.
- An arXiv copy listed in `ids.arxiv` is kept as a second source link so dedupe can merge it with arXiv results.
- Passages come from the abstract, which OpenAlex only ships as an inverted index (word to positions). The adapter rebuilds it by joining words with single spaces, so punctuation is kept but original spacing and line breaks are not. The locator says so. Passages are exact slices of that rebuilt text.
- A 429 with a long `Retry-After` (a spent daily budget) fails at once with a hint to set a key, rather than waiting up to an hour.

Known data quirk, seen in the recorded fixtures: OpenAlex can attach a book review's DOI and reviewer to the book itself ("Babel and Babylon" appears under an American Historical Review DOI with the reviewer listed as a co-author), and an "abstract" can be a table of contents. The adapter passes these through unchanged; the verify stage and the reader have to judge them.

Fixtures in `tests/fixtures/openalex/` are real responses recorded with `npm run record -- openalex`.

## Sources

Automated in phase 1: OpenAlex, Library of Congress Chronicling America (loc.gov API only; the legacy chroniclingamerica.loc.gov API was retired in 2025), and arXiv.

Marked "manual import" and never automated: JSTOR, WorldCat, Artstor, Elicit (`src/adapters/manual.ts`).
