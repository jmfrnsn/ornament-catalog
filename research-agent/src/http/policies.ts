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
}

// Numbers come from each provider's published limits, checked December 2026.
export const DEFAULT_HOST_POLICIES: Record<string, HostPolicy> = {
  // 10 req/s without a key, 30 with one. Stay well under.
  "api.openalex.org": { minIntervalMs: 150, maxConcurrent: 4, robots: "respect" },
  // loc.gov JSON API: 20 req/min, 1 hour block when exceeded. robots.txt adds Crawl-delay: 5.
  "www.loc.gov": { minIntervalMs: 3_000, maxConcurrent: 1, robots: "respect" },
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
};

export const FALLBACK_POLICY: HostPolicy = { minIntervalMs: 2_000, maxConcurrent: 1, robots: "respect" };
