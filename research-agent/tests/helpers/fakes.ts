import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskCache } from "../../src/http/cache.js";
import { HttpClient, type HttpClientOptions } from "../../src/http/client.js";
import type { Clock } from "../../src/http/rateLimiter.js";

/** Virtual time: sleep advances the clock instantly and records each wait. */
export class FakeClock implements Clock {
  t = 1_700_000_000_000;
  readonly sleeps: number[] = [];
  now = () => this.t;
  sleep = (ms: number) => {
    this.sleeps.push(ms);
    this.t += ms;
    return Promise.resolve();
  };
}

export interface FakeRoute {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  throws?: boolean;
}

/** fetch stand-in. Each URL gets a queue of responses; the last one repeats. */
export function fakeFetch(routes: Record<string, FakeRoute[] | FakeRoute>) {
  const calls: Array<{ url: string; headers: Record<string, string>; at?: number }> = [];
  const queues = new Map(Object.entries(routes).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v]]));
  const impl = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    const queue = queues.get(url);
    if (!queue || queue.length === 0) {
      return Promise.resolve(new Response("not found", { status: 404 }));
    }
    const route = (queue.length > 1 ? queue.shift() : queue[0])!;
    if (route.throws) return Promise.reject(new TypeError("fetch failed"));
    return Promise.resolve(
      new Response(route.body ?? "", {
        status: route.status ?? 200,
        headers: { "content-type": "application/json", ...route.headers },
      }),
    );
  };
  return { impl: impl as typeof fetch, calls };
}

export const testConfig = {
  CONTACT_EMAIL: "researcher@example.org",
  USER_AGENT_APP: "provenance-agent/0.1",
  HTTP_MAX_RETRIES: 3,
  HTTP_TIMEOUT_MS: 5_000,
  CACHE_DIR: "unused",
  CACHE_TTL_HOURS: 1,
};

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "prov-agent-"));
}

export function makeClient(
  routes: Record<string, FakeRoute[] | FakeRoute>,
  overrides: Partial<HttpClientOptions> = {},
) {
  const clock = new FakeClock();
  const fetch = fakeFetch(routes);
  const cache = new DiskCache(tempDir(), 60 * 60 * 1000, clock.now);
  const client = new HttpClient({
    config: testConfig,
    fetchImpl: fetch.impl,
    clock,
    random: () => 0.5,
    cache,
    ...overrides,
  });
  return { client, clock, fetch, cache };
}

export interface Fixture {
  request_url: string;
  recorded_at: string;
  status: number;
  content_type: string;
  body: string;
}

/** Loads recorded fixtures into fakeFetch routes, plus an allow-all robots.txt per host. */
export function fixtureRoutes(dir: string, names: string[]): Record<string, FakeRoute> {
  const routes: Record<string, FakeRoute> = {};
  for (const name of names) {
    const f = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as Fixture;
    routes[f.request_url] = { status: f.status, body: f.body, headers: { "content-type": f.content_type } };
    const host = new URL(f.request_url).origin;
    routes[`${host}/robots.txt`] ??= { status: 200, body: "User-agent: *\nAllow: /\n", headers: { "content-type": "text/plain" } };
  }
  return routes;
}

export function loadFixture(dir: string, name: string): Fixture {
  return JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as Fixture;
}
