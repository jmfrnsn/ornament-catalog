import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { redact } from "../log.js";

const CacheEntrySchema = z.object({
  url: z.string(),
  stored_at: z.number(),
  status: z.number(),
  content_type: z.string(),
  body: z.string(),
});
export type CacheEntry = z.infer<typeof CacheEntrySchema>;

/**
 * On-disk response cache keyed by request URL. Request URLs must not carry
 * secrets (keys go in headers), and the stored URL is redacted as a backstop.
 */
export class DiskCache {
  constructor(
    private readonly dir: string,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get defaultTtlMs(): number {
    return this.ttlMs;
  }

  static keyFor(url: string): string {
    return createHash("sha256").update(url).digest("hex");
  }

  private pathFor(url: string): string {
    return join(this.dir, `${DiskCache.keyFor(url)}.json`);
  }

  async get(url: string, ttlMs = this.ttlMs): Promise<CacheEntry | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.pathFor(url), "utf8");
    } catch {
      return undefined;
    }
    const parsed = CacheEntrySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    if (this.now() - parsed.data.stored_at > ttlMs) return undefined;
    return parsed.data;
  }

  async set(url: string, entry: Omit<CacheEntry, "url" | "stored_at">): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const record: CacheEntry = { ...entry, url: redact(url), stored_at: this.now() };
    const target = this.pathFor(url);
    const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, JSON.stringify(record));
    await rename(tmp, target);
  }
}
