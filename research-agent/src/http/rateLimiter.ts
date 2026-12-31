export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

interface HostState {
  intervalMs: number;
  maxConcurrent: number;
  active: number;
  nextStartAt: number;
  waiters: Array<() => void>;
}

/**
 * Per-host limiter: at most `maxConcurrent` requests in flight, and request
 * starts spaced at least `intervalMs` apart. `pause` pushes the next start out,
 * which is how a 429 Retry-After slows every caller on that host.
 */
export class HostRateLimiter {
  private readonly hosts = new Map<string, HostState>();

  constructor(private readonly clock: Clock = realClock) {}

  configure(host: string, intervalMs: number, maxConcurrent: number): void {
    const state = this.hosts.get(host);
    if (state) {
      state.intervalMs = Math.max(state.intervalMs, intervalMs);
      state.maxConcurrent = Math.min(state.maxConcurrent, maxConcurrent);
    } else {
      this.hosts.set(host, { intervalMs, maxConcurrent, active: 0, nextStartAt: 0, waiters: [] });
    }
  }

  intervalFor(host: string): number | undefined {
    return this.hosts.get(host)?.intervalMs;
  }

  pause(host: string, ms: number): void {
    const state = this.mustGet(host);
    state.nextStartAt = Math.max(state.nextStartAt, this.clock.now() + ms);
  }

  async schedule<T>(host: string, task: () => Promise<T>): Promise<T> {
    const state = this.mustGet(host);
    while (state.active >= state.maxConcurrent) {
      await new Promise<void>((resolve) => state.waiters.push(resolve));
    }
    state.active += 1;
    try {
      // Re-check after each sleep: a pause() may have moved the start time.
      for (;;) {
        const wait = state.nextStartAt - this.clock.now();
        if (wait <= 0) break;
        await this.clock.sleep(wait);
      }
      state.nextStartAt = this.clock.now() + state.intervalMs;
      return await task();
    } finally {
      state.active -= 1;
      state.waiters.shift()?.();
    }
  }

  private mustGet(host: string): HostState {
    const state = this.hosts.get(host);
    if (!state) throw new Error(`Rate limiter has no policy for host ${host}`);
    return state;
  }
}
