import { userAgent, type Config } from "../config.js";
import { log, redact } from "../log.js";
import { backoffDelay, isRetryableStatus, parseRetryAfter, type BackoffOptions, DEFAULT_BACKOFF } from "./backoff.js";
import { isBlockedHost } from "./blocklist.js";
import { DiskCache } from "./cache.js";
import { BlockedHostError, HttpError, RetriesExhaustedError, RobotsDisallowedError } from "./errors.js";
import { DEFAULT_HOST_POLICIES, FALLBACK_POLICY, type HostPolicy } from "./policies.js";
import { HostRateLimiter, realClock, type Clock } from "./rateLimiter.js";
import { ALLOW_ALL, DISALLOW_ALL, isPathAllowed, parseRobots, type RobotsRules } from "./robots.js";

export type Expect = "json" | "xml" | "text";

export interface GetOptions {
  expect?: Expect;
  /** Extra headers, e.g. Authorization. Never put secrets in the URL: it is the cache key. */
  headers?: Record<string, string>;
  ttlMs?: number;
  noCache?: boolean;
}

export interface HttpResult {
  url: string;
  status: number;
  contentType: string;
  body: string;
  fromCache: boolean;
}

export interface HttpClientOptions {
  config: Pick<Config, "CONTACT_EMAIL" | "USER_AGENT_APP" | "HTTP_MAX_RETRIES" | "HTTP_TIMEOUT_MS" | "CACHE_DIR" | "CACHE_TTL_HOURS">;
  fetchImpl?: typeof fetch;
  clock?: Clock;
  random?: () => number;
  cache?: DiskCache;
  policies?: Record<string, HostPolicy>;
  backoff?: BackoffOptions;
  /** A Retry-After longer than this fails the request instead of stalling the run. */
  maxRetryAfterMs?: number;
}

const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;

const ACCEPT: Record<Expect, string> = {
  json: "application/json",
  xml: "application/atom+xml, application/xml;q=0.9, text/xml;q=0.8",
  text: "text/plain, text/html;q=0.9, */*;q=0.5",
};

type Attempt =
  | { kind: "done"; result: HttpResult }
  | { kind: "retry"; problem: string; waitMs?: number };

export class HttpClient {
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly cache: DiskCache;
  private readonly policies: Record<string, HostPolicy>;
  private readonly backoff: BackoffOptions;
  private readonly maxRetryAfterMs: number;
  private readonly limiter: HostRateLimiter;
  private readonly robots = new Map<string, Promise<RobotsRules>>();
  private readonly ua: string;

  constructor(private readonly opts: HttpClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.clock = opts.clock ?? realClock;
    this.random = opts.random ?? Math.random;
    this.cache = opts.cache ?? new DiskCache(opts.config.CACHE_DIR, opts.config.CACHE_TTL_HOURS * 3_600_000);
    this.policies = opts.policies ?? DEFAULT_HOST_POLICIES;
    this.backoff = opts.backoff ?? DEFAULT_BACKOFF;
    this.maxRetryAfterMs = opts.maxRetryAfterMs ?? 5 * 60_000;
    this.limiter = new HostRateLimiter(this.clock);
    this.ua = userAgent(opts.config);
  }

  get userAgent(): string {
    return this.ua;
  }

  async getJson(url: string, opts: Omit<GetOptions, "expect"> = {}): Promise<unknown> {
    const res = await this.get(url, { ...opts, expect: "json" });
    try {
      return JSON.parse(res.body) as unknown;
    } catch {
      throw new HttpError(res.status, url, "response was not valid JSON");
    }
  }

  async get(url: string, opts: GetOptions = {}): Promise<HttpResult> {
    const parsed = new URL(url);
    if (isBlockedHost(parsed.hostname)) throw new BlockedHostError(parsed.hostname);

    const policy = this.policyFor(parsed.hostname);
    if (!opts.noCache) {
      const hit = await this.cache.get(url, cacheTtl(opts.ttlMs ?? this.cache.defaultTtlMs, policy));
      if (hit) {
        log.debug("cache hit", { url: redact(url) });
        return { url, status: hit.status, contentType: hit.content_type, body: hit.body, fromCache: true };
      }
    }

    const rules = await this.robotsFor(parsed);
    if (policy.robots === "respect" && !isPathAllowed(rules, parsed.pathname + parsed.search)) {
      throw new RobotsDisallowedError(url);
    }

    const expect = opts.expect ?? "json";
    const maxRetries = this.opts.config.HTTP_MAX_RETRIES;
    let lastProblem = "no attempt made";

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const outcome = await this.attempt(parsed, expect, opts.headers, policy.timeoutMs ?? this.opts.config.HTTP_TIMEOUT_MS);
      if (outcome.kind === "done") {
        if (!opts.noCache) await this.cache.set(url, toCacheEntry(outcome.result));
        return outcome.result;
      }
      lastProblem = outcome.problem;
      if (attempt === maxRetries) break;
      const waitMs = Math.max(backoffDelay(attempt, this.random, this.backoff), outcome.waitMs ?? 0);
      log.warn("retrying request", { url: redact(url), attempt: attempt + 1, waitMs, problem: outcome.problem });
      this.limiter.pause(parsed.hostname, waitMs);
    }
    throw new RetriesExhaustedError(url, maxRetries + 1, lastProblem);
  }

  private async attempt(url: URL, expect: Expect, headers: Record<string, string> | undefined, timeoutMs: number): Promise<Attempt> {
    let response: Response;
    let body: string;
    try {
      response = await this.limiter.schedule(url.hostname, () =>
        this.fetchImpl(url, {
          headers: { "User-Agent": this.ua, Accept: ACCEPT[expect], ...headers },
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "follow",
        }),
      );
      body = await response.text();
    } catch (err) {
      return { kind: "retry", problem: `network error: ${err instanceof Error ? err.name : "unknown"}` };
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (isRetryableStatus(response.status)) {
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.clock.now());
      if (retryAfter !== undefined && retryAfter > this.maxRetryAfterMs) {
        throw new HttpError(response.status, url.href, `server asked to wait ${Math.round(retryAfter / 1000)}s`);
      }
      return { kind: "retry", problem: `HTTP ${response.status}`, waitMs: retryAfter };
    }
    if (!response.ok) throw new HttpError(response.status, url.href);

    // loc.gov can answer an overloaded JSON request with a 200 HTML CAPTCHA page.
    if (expect === "json" && contentType.includes("text/html")) {
      return { kind: "retry", problem: "HTML (possible CAPTCHA) where JSON was expected" };
    }
    return { kind: "done", result: { url: url.href, status: response.status, contentType, body, fromCache: false } };
  }

  private policyFor(host: string): HostPolicy {
    const policy = this.policies[host] ?? FALLBACK_POLICY;
    if (this.limiter.intervalFor(host) === undefined) {
      this.limiter.configure(host, policy.minIntervalMs, policy.maxConcurrent);
    }
    return policy;
  }

  private robotsFor(url: URL): Promise<RobotsRules> {
    let pending = this.robots.get(url.host);
    if (!pending) {
      pending = this.loadRobots(url).then((rules) => {
        if (rules.crawlDelaySeconds) {
          const policy = this.policyFor(url.hostname);
          this.limiter.configure(url.hostname, rules.crawlDelaySeconds * 1000, policy.maxConcurrent);
        }
        return rules;
      });
      this.robots.set(url.host, pending);
    }
    return pending;
  }

  private async loadRobots(url: URL): Promise<RobotsRules> {
    const robotsUrl = `${url.protocol}//${url.host}/robots.txt`;
    const token = this.opts.config.USER_AGENT_APP.split("/")[0] ?? "provenance-agent";
    const cached = await this.cache.get(robotsUrl, ROBOTS_TTL_MS);
    if (cached) return robotsFromStatus(cached.status, cached.body, token);

    let status: number;
    let body = "";
    try {
      const res = await this.limiter.schedule(url.hostname, () =>
        this.fetchImpl(robotsUrl, {
          headers: { "User-Agent": this.ua, Accept: "text/plain" },
          signal: AbortSignal.timeout(this.opts.config.HTTP_TIMEOUT_MS),
        }),
      );
      status = res.status;
      body = await res.text();
    } catch {
      log.warn("robots.txt unreachable; treating host as disallowed", { host: url.host });
      return DISALLOW_ALL;
    }
    if (status < 500) await this.cache.set(robotsUrl, { status, content_type: "text/plain", body });
    return robotsFromStatus(status, body, token);
  }
}

// RFC 9309: 4xx means no restrictions; 5xx or unreachable means assume full disallow.
function robotsFromStatus(status: number, body: string, token: string): RobotsRules {
  if (status >= 200 && status < 300) return parseRobots(body, token);
  if (status >= 400 && status < 500) return ALLOW_ALL;
  return DISALLOW_ALL;
}

function toCacheEntry(r: HttpResult) {
  return { status: r.status, content_type: r.contentType, body: r.body };
}

/** The requested TTL, shortened to the host's cap when its terms limit caching. */
export function cacheTtl(requestedMs: number, policy: HostPolicy): number {
  return policy.maxCacheTtlMs === undefined ? requestedMs : Math.min(requestedMs, policy.maxCacheTtlMs);
}
