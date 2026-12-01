import { RateLimitStoreError, type RateLimitStore } from "./types";

const DEFAULT_COMMAND_TIMEOUT_MS = 3_000;
const MIN_COMMAND_TIMEOUT_MS = 250;
const MAX_COMMAND_TIMEOUT_MS = 10_000;

/**
 * INCR + set the window TTL in one atomic server-side step, so a counter key
 * can never be created without an expiry (even if the client disconnects).
 */
const INCREMENT_WITH_TTL_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`.trim();

/**
 * Extend a lock only while this request still owns it. The GET/compare runs
 * inside Redis, so a request whose lock expired and was taken over by another
 * instance gets 0 back and can never extend (or steal) the new holder's lock.
 */
const REFRESH_IF_VALUE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`.trim();

const RELEASE_IF_VALUE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`.trim();

interface UpstashOptions {
  url: string;
  token: string;
  prefix: string;
  /** Hard deadline for one Redis round trip (request + response body). */
  timeoutMs?: number;
  /** Injectable for deterministic tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_COMMAND_TIMEOUT_MS;
  return Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(MIN_COMMAND_TIMEOUT_MS, Math.floor(value)));
}

/**
 * Distributed limiter backed by the Upstash Redis REST API.
 *
 * Vercel runs each request on a possibly different serverless instance, so the
 * counters, cooldown markers and concurrency locks all live in Redis. Plain
 * `fetch` is used to avoid adding an SDK dependency; every command here is a
 * single HTTP round trip and state-changing commands are atomic in Redis (Lua
 * for increment-with-TTL and compare-and-delete/refresh, `SET NX PX` for locks).
 *
 * Every request is bounded by `timeoutMs`. The deadline covers the response
 * body too (the abort signal stays attached to the fetch), so a hung or
 * half-open connection can never hold a request open indefinitely.
 */
export class UpstashRateLimitStore implements RateLimitStore {
  readonly kind = "redis" as const;

  private readonly url: string;
  private readonly token: string;
  private readonly prefix: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor({ url, token, prefix, timeoutMs, fetchImpl }: UpstashOptions) {
    this.url = url.replace(/\/+$/, "");
    this.token = token;
    this.prefix = prefix;
    this.timeoutMs = clampTimeout(timeoutMs);
    this.fetchImpl = fetchImpl ?? fetch;
  }

  async incrementWindow(key: string, windowSeconds: number): Promise<number> {
    const result = await this.command([
      "EVAL",
      INCREMENT_WITH_TTL_SCRIPT,
      "1",
      this.key(key),
      String(Math.max(1, Math.ceil(windowSeconds))),
    ]);
    const count = Number(result);
    if (!Number.isFinite(count)) {
      throw new RateLimitStoreError("The rate limit store returned an unexpected counter value.");
    }
    return count;
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
    const result = await this.command([
      "SET",
      this.key(key),
      value,
      "NX",
      "PX",
      String(Math.max(1, Math.ceil(ttlMs))),
    ]);
    return result === "OK";
  }

  async get(key: string): Promise<string | null> {
    const result = await this.command(["GET", this.key(key)]);
    if (typeof result === "string") return result;
    if (typeof result === "number") return String(result);
    return null;
  }

  async ttlMs(key: string): Promise<number> {
    const result = await this.command(["PTTL", this.key(key)]);
    const ttl = Number(result);
    return Number.isFinite(ttl) ? ttl : -2;
  }

  async refreshIfValue(key: string, value: string, ttlMs: number): Promise<boolean> {
    const result = await this.command([
      "EVAL",
      REFRESH_IF_VALUE_SCRIPT,
      "1",
      this.key(key),
      value,
      String(Math.max(1, Math.ceil(ttlMs))),
    ]);
    return Number(result) === 1;
  }

  async releaseIfValue(key: string, value: string): Promise<void> {
    await this.command(["EVAL", RELEASE_IF_VALUE_SCRIPT, "1", this.key(key), value]);
  }

  async delete(key: string): Promise<void> {
    await this.command(["DEL", this.key(key)]);
  }

  private key(key: string): string {
    return `${this.prefix}:${key}`;
  }

  private async command(args: string[]): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      let response: Response;
      let payload: unknown;
      try {
        response = await this.fetchImpl(this.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(args),
          cache: "no-store",
          signal: controller.signal,
        });
        // Reading the body inside the same deadline window matters: a server
        // that sends headers and then stalls must not hang the request.
        payload = await response.json().catch(() => null);
      } catch {
        // Never log the URL/token or the command payload.
        throw new RateLimitStoreError("The rate limit store could not be reached.");
      }

      if (!response.ok) {
        throw new RateLimitStoreError(
          `The rate limit store rejected a command (HTTP ${response.status}).`,
        );
      }
      if (isRecord(payload) && typeof payload.error === "string") {
        throw new RateLimitStoreError("The rate limit store returned an error.");
      }
      return isRecord(payload) ? payload.result : null;
    } finally {
      clearTimeout(timer);
    }
  }
}
