export interface HostPolicy {
  /** Minimum spacing between request starts. Raised further by robots Crawl-delay. */
  minIntervalMs: number;
  maxConcurrent: number;
  /**
   * "respect": robots.txt Allow/Disallow is enforced.
   * "api-terms": the host's robots.txt targets crawlers, and its published API
   * terms (termsUrl) authorize programmatic access. Crawl-delay still applies.
   */
  robots: "respect" | "api-terms";
  termsUrl?: string;
  /** Longest a cached response may be reused, when the host's terms limit caching. */
  maxCacheTtlMs?: number;
  /** Per-request timeout for hosts known to answer slowly. Defaults to HTTP_TIMEOUT_MS. */
  timeoutMs?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Numbers come from each provider's published limits, checked December 2026.
export const DEFAULT_HOST_POLICIES: Record<string, HostPolicy> = {
  // 10 req/s without a key, 30 with one. Stay well under.
  "api.openalex.org": { minIntervalMs: 150, maxConcurrent: 4, robots: "respect" },
  // loc.gov JSON API: 20 req/min, 1 hour block when exceeded. robots.txt adds Crawl-delay: 5.
  // Searches often take 30 seconds or more to answer, so the timeout is longer.
  "www.loc.gov": { minIntervalMs: 3_000, maxConcurrent: 1, robots: "respect", timeoutMs: 90_000 },
  // loc.gov text and image services: 150 req/min.
  "tile.loc.gov": { minIntervalMs: 500, maxConcurrent: 1, robots: "respect" },
  // arXiv legacy API: 1 request every 3 seconds, single connection.
  // export.arxiv.org/robots.txt is "Disallow: /", but the API terms permit this use.
  "export.arxiv.org": {
    minIntervalMs: 3_000,
    maxConcurrent: 1,
    robots: "api-terms",
    termsUrl: "https://info.arxiv.org/help/api/tou.html",
  },
  // arxiv.org /abs, /pdf and /html are allowed by robots.txt with Crawl-delay: 15.
  "arxiv.org": { minIntervalMs: 3_000, maxConcurrent: 1, robots: "respect" },
  // The Met: "Please limit request rate to 80 requests per second" (metmuseum.github.io).
  // No robots.txt on this host (404), which RFC 9309 treats as no restrictions.
  "collectionapi.metmuseum.org": { minIntervalMs: 100, maxConcurrent: 2, robots: "respect" },
  // Art Institute of Chicago: anonymous users are throttled to 60 requests per minute (api.artic.edu/docs).
  "api.artic.edu": { minIntervalMs: 1_000, maxConcurrent: 1, robots: "respect" },
  // Cleveland Museum of Art Open Access: no published limit, so one request a second.
  "openaccess-api.clevelandart.org": { minIntervalMs: 1_000, maxConcurrent: 1, robots: "respect" },
  // V&A: at most 1 request a second, 3,000 a day, and no caching beyond four weeks
  // (www.vam.ac.uk/info/va-websites-terms-conditions, section 9). No robots.txt (404).
  "api.vam.ac.uk": {
    minIntervalMs: 1_000,
    maxConcurrent: 1,
    robots: "respect",
    termsUrl: "https://www.vam.ac.uk/info/va-websites-terms-conditions",
    maxCacheTtlMs: 28 * DAY_MS,
  },
  // Rijksmuseum Search API and Linked Data resolver: no published limit, so one request a second.
  "data.rijksmuseum.nl": { minIntervalMs: 1_000, maxConcurrent: 1, robots: "respect" },
  // Internet Archive: no published limit for advancedsearch or /metadata; one request a second.
  // robots.txt disallows only /control/ and /report/.
  "archive.org": { minIntervalMs: 1_000, maxConcurrent: 1, robots: "respect" },
  // Gallica via the BnF gateway: 150 req/min per IP overall, SRU search 10/min, page text 20/min
  // (api.bnf.fr/fr/conditions-dutilisation-et-quotas-des-api-gallica). One host serves all of
  // them, so the strictest limit sets the spacing. No robots.txt (404).
  "openapi.bnf.fr": {
    minIntervalMs: 6_000,
    maxConcurrent: 1,
    robots: "respect",
    termsUrl: "https://api.bnf.fr/fr/conditions-dutilisation-et-quotas-des-api-gallica",
  },
};

export const FALLBACK_POLICY: HostPolicy = { minIntervalMs: 2_000, maxConcurrent: 1, robots: "respect" };
