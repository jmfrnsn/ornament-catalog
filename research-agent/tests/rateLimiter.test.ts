import { describe, expect, it } from "vitest";
import { HostRateLimiter } from "../src/http/rateLimiter.js";
import { FakeClock } from "./helpers/fakes.js";

describe("HostRateLimiter", () => {
  it("spaces request starts on one host by the interval", async () => {
    const clock = new FakeClock();
    const limiter = new HostRateLimiter(clock);
    limiter.configure("www.loc.gov", 3_000, 1);
    const starts: number[] = [];
    await Promise.all([1, 2, 3].map(() => limiter.schedule("www.loc.gov", () => Promise.resolve(starts.push(clock.now())))));
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(3_000);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(3_000);
  });

  it("keeps hosts independent", async () => {
    const clock = new FakeClock();
    const limiter = new HostRateLimiter(clock);
    limiter.configure("a", 10_000, 1);
    limiter.configure("b", 10_000, 1);
    await limiter.schedule("a", () => Promise.resolve());
    const before = clock.now();
    await limiter.schedule("b", () => Promise.resolve());
    expect(clock.now()).toBe(before);
  });

  it("only ever tightens a host's limits", () => {
    const limiter = new HostRateLimiter(new FakeClock());
    limiter.configure("h", 3_000, 2);
    limiter.configure("h", 5_000, 4);
    expect(limiter.intervalFor("h")).toBe(5_000);
  });

  it("pause delays the next start for every caller", async () => {
    const clock = new FakeClock();
    const limiter = new HostRateLimiter(clock);
    limiter.configure("h", 0, 1);
    const t0 = clock.now();
    limiter.pause("h", 30_000);
    await limiter.schedule("h", () => Promise.resolve());
    expect(clock.now() - t0).toBe(30_000);
  });
});
