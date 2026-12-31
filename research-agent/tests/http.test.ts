import { describe, expect, it } from "vitest";
import { backoffDelay, parseRetryAfter } from "../src/http/backoff.js";
import { isBlockedHost } from "../src/http/blocklist.js";
import { DiskCache } from "../src/http/cache.js";
import { BlockedHostError, HttpError, RetriesExhaustedError, RobotsDisallowedError } from "../src/http/errors.js";
import { FakeClock, makeClient, tempDir } from "./helpers/fakes.js";

const OA = "https://api.openalex.org/works?search=silent+film";
const OA_ROBOTS = "https://api.openalex.org/robots.txt";
const ok = (body: unknown) => ({ status: 200, body: JSON.stringify(body) });
const allowAll = { status: 200, body: "User-agent: *\nAllow: /\n", headers: { "content-type": "text/plain" } };

describe("HttpClient", () => {
  it("sends a descriptive User-Agent with the contact email", async () => {
    const { client, fetch } = makeClient({ [OA_ROBOTS]: allowAll, [OA]: ok({ results: [] }) });
    await client.getJson(OA);
    const call = fetch.calls.find((c) => c.url === OA)!;
    expect(call.headers["User-Agent"]).toContain("mailto:researcher@example.org");
  });

  it("serves repeat requests from the disk cache", async () => {
    const { client, fetch } = makeClient({ [OA_ROBOTS]: allowAll, [OA]: ok({ n: 1 }) });
    await client.getJson(OA);
    const second = await client.get(OA);
    expect(second.fromCache).toBe(true);
    expect(fetch.calls.filter((c) => c.url === OA)).toHaveLength(1);
  });

  it("refetches after the cache TTL expires", async () => {
    const { client, clock, fetch } = makeClient({ [OA_ROBOTS]: allowAll, [OA]: ok({ n: 1 }) });
    await client.getJson(OA);
    clock.t += 2 * 60 * 60 * 1000;
    const again = await client.get(OA);
    expect(again.fromCache).toBe(false);
    expect(fetch.calls.filter((c) => c.url === OA)).toHaveLength(2);
  });

  it("retries 429 and 5xx with backoff, then succeeds", async () => {
    const { client, clock, fetch } = makeClient({
      [OA_ROBOTS]: allowAll,
      [OA]: [{ status: 429 }, { status: 503 }, ok({ done: true })],
    });
    expect(await client.getJson(OA)).toEqual({ done: true });
    expect(fetch.calls.filter((c) => c.url === OA)).toHaveLength(3);
    // random() = 0.5, base 1s: waits of 500ms then 1000ms.
    expect(clock.sleeps).toEqual(expect.arrayContaining([500, 1000]));
  });

  it("honors Retry-After when it is longer than the backoff", async () => {
    const { client, clock } = makeClient({
      [OA_ROBOTS]: allowAll,
      [OA]: [{ status: 429, headers: { "retry-after": "20" } }, ok({})],
    });
    await client.getJson(OA);
    expect(clock.sleeps).toContain(20_000);
  });

  it("fails fast when Retry-After exceeds the allowed wait", async () => {
    const { client } = makeClient({ [OA_ROBOTS]: allowAll, [OA]: { status: 429, headers: { "retry-after": "3600" } } });
    await expect(client.getJson(OA)).rejects.toBeInstanceOf(HttpError);
  });

  it("stops at the hard retry cap", async () => {
    const { client, fetch } = makeClient({ [OA_ROBOTS]: allowAll, [OA]: { status: 500 } });
    await expect(client.getJson(OA)).rejects.toBeInstanceOf(RetriesExhaustedError);
    expect(fetch.calls.filter((c) => c.url === OA)).toHaveLength(4); // 1 try + 3 retries
  });

  it("retries network errors", async () => {
    const { client } = makeClient({ [OA_ROBOTS]: allowAll, [OA]: [{ throws: true }, ok({ ok: 1 })] });
    expect(await client.getJson(OA)).toEqual({ ok: 1 });
  });

  it("does not retry other 4xx responses", async () => {
    const { client, fetch } = makeClient({ [OA_ROBOTS]: allowAll, [OA]: { status: 404 } });
    await expect(client.getJson(OA)).rejects.toBeInstanceOf(HttpError);
    expect(fetch.calls.filter((c) => c.url === OA)).toHaveLength(1);
  });

  it("treats an HTML page where JSON was expected as a soft block and retries", async () => {
    const LOC = "https://www.loc.gov/collections/chronicling-america/?q=film&fo=json";
    const { client } = makeClient({
      "https://www.loc.gov/robots.txt": { status: 200, body: "User-agent: *\nCrawl-Delay: 5\n", headers: { "content-type": "text/plain" } },
      [LOC]: [{ status: 200, body: "<html>captcha</html>", headers: { "content-type": "text/html" } }, ok({ results: [] })],
    });
    expect(await client.getJson(LOC)).toEqual({ results: [] });
  });

  it("raises a host's spacing to its robots Crawl-delay", async () => {
    const base = "https://www.loc.gov/collections/chronicling-america/?fo=json&q=";
    const { client, clock } = makeClient({
      "https://www.loc.gov/robots.txt": { status: 200, body: "User-agent: *\nCrawl-Delay: 5\n", headers: { "content-type": "text/plain" } },
      [`${base}a`]: ok({}),
      [`${base}b`]: ok({}),
    });
    const starts: number[] = [];
    await client.getJson(`${base}a`);
    starts.push(clock.now());
    await client.getJson(`${base}b`);
    starts.push(clock.now());
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(5_000);
  });

  it("refuses paths robots.txt disallows", async () => {
    const url = "https://www.loc.gov/search/?q=film&fo=json";
    const { client, fetch } = makeClient({
      "https://www.loc.gov/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /search\n", headers: { "content-type": "text/plain" } },
    });
    await expect(client.get(url)).rejects.toBeInstanceOf(RobotsDisallowedError);
    expect(fetch.calls.some((c) => c.url === url)).toBe(false);
  });

  it("lets an api-terms host through a crawler-only robots.txt", async () => {
    const url = "https://export.arxiv.org/api/query?search_query=all:film";
    const { client } = makeClient({
      "https://export.arxiv.org/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /\n", headers: { "content-type": "text/plain" } },
      [url]: { status: 200, body: "<feed/>", headers: { "content-type": "application/atom+xml" } },
    });
    expect((await client.get(url, { expect: "xml" })).body).toBe("<feed/>");
  });

  it("treats a missing robots.txt as allow-all and an unreachable one as disallow-all", async () => {
    const a = makeClient({ [OA_ROBOTS]: { status: 404 }, [OA]: ok({}) });
    await expect(a.client.getJson(OA)).resolves.toEqual({});
    const b = makeClient({ [OA_ROBOTS]: { throws: true }, [OA]: ok({}) });
    await expect(b.client.getJson(OA)).rejects.toBeInstanceOf(RobotsDisallowedError);
  });

  it("never contacts blocked hosts", async () => {
    const { client, fetch } = makeClient({});
    await expect(client.get("https://sci-hub.example/10.1000/x")).rejects.toBeInstanceOf(BlockedHostError);
    expect(fetch.calls).toHaveLength(0);
  });

  it("keeps secrets in headers, out of the cache file", async () => {
    const dir = tempDir();
    const clock = new FakeClock();
    const cache = new DiskCache(dir, 60_000, clock.now);
    const { client } = makeClient({ [OA_ROBOTS]: allowAll, [OA]: ok({}) }, { cache, clock });
    await client.getJson(OA, { headers: { Authorization: "Bearer oa-secret-xyz" } });
    const { readdirSync, readFileSync } = await import("node:fs");
    const contents = readdirSync(dir).map((f) => readFileSync(`${dir}/${f}`, "utf8")).join("\n");
    expect(contents).not.toContain("oa-secret-xyz");
  });
});

describe("backoff helpers", () => {
  it("grows exponentially up to the cap, with full jitter", () => {
    const max = () => 0.999999;
    expect(backoffDelay(0, max)).toBe(999);
    expect(backoffDelay(3, max)).toBe(7_999);
    expect(backoffDelay(20, max)).toBe(59_999);
    expect(backoffDelay(5, () => 0)).toBe(0);
  });

  it("parses Retry-After seconds and HTTP dates", () => {
    expect(parseRetryAfter("12", 0)).toBe(12_000);
    const now = Date.parse("2026-12-30T00:00:00Z");
    expect(parseRetryAfter("Wed, 30 Dec 2026 00:00:30 GMT", now)).toBe(30_000);
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });
});

describe("blocklist", () => {
  it("matches piracy hosts across TLDs and subdomains, and nothing else", () => {
    for (const h of ["sci-hub.se", "www.sci-hub.ru", "libgen.is", "annas-archive.org", "z-library.sk"]) {
      expect(isBlockedHost(h)).toBe(true);
    }
    for (const h of ["api.openalex.org", "www.loc.gov", "export.arxiv.org", "libguides.example.edu"]) {
      expect(isBlockedHost(h)).toBe(false);
    }
  });
});
