import type { RateLimitStore } from "./types";

interface MemoryEntry {
  value: string;
  expiresAt: number;
}

const DEFAULT_MAX_ENTRIES = 5_000;

/**
 * Single-instance rate-limit store.
 *
 * Only valid when one process handles every request, which is not true on
 * serverless. It is used for local development (explicitly labelled) and in
 * tests, and production refuses to select it.
 *
 * Growth is bounded: expired entries are swept whenever the map reaches its
 * cap, and the oldest entries are then dropped so a flood of unique clients
 * cannot exhaust memory.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  readonly kind = "memory" as const;

  private readonly entries = new Map<string, MemoryEntry>();
  private readonly maxEntries: number;
  private readonly clock: () => number;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES, clock: () => number = Date.now) {
    this.maxEntries = maxEntries;
    this.clock = clock;
  }

  /** Exposed for tests and diagnostics only. */
  get size(): number {
    return this.entries.size;
  }

  async incrementWindow(key: string, windowSeconds: number): Promise<number> {
    const now = this.clock();
    const existing = this.entries.get(key);
    const current = existing && existing.expiresAt > now ? Number(existing.value) || 0 : 0;
    const next = current + 1;
    this.write(key, String(next), now + windowSeconds * 1000);
    return next;
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
    const now = this.clock();
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > now) return false;
    this.write(key, value, now + ttlMs);
    return true;
  }

  async get(key: string): Promise<string | null> {
    const now = this.clock();
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async ttlMs(key: string): Promise<number> {
    const now = this.clock();
    const entry = this.entries.get(key);
    if (!entry) return -2;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return -2;
    }
    return entry.expiresAt - now;
  }

  async refreshIfValue(key: string, value: string, ttlMs: number): Promise<boolean> {
    const current = await this.get(key);
    if (current !== value) return false;
    const now = this.clock();
    this.write(key, value, now + ttlMs);
    return true;
  }

  async releaseIfValue(key: string, value: string): Promise<void> {
    const current = await this.get(key);
    if (current === value) this.entries.delete(key);
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  private write(key: string, value: string, expiresAt: number): void {
    // Refresh insertion order so the oldest key is the least recently used.
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt });
    if (this.entries.size >= this.maxEntries) this.trim();
  }

  private trim(): void {
    const now = this.clock();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}
