import { MemoryRateLimitStore } from "./memory-store";
import { UpstashRateLimitStore } from "./upstash-store";
import type { RateLimitStore } from "./types";

export type RateLimitStoreMode = "auto" | "memory" | "redis";

export interface RateLimitConfig {
  /** Accepted analyses per client per minute. */
  perMinute: number;
  /** Accepted analyses per client per hour. */
  perHour: number;
  /** Minimum seconds between accepted analyses for one client. */
  cooldownSeconds: number;
  /** Concurrent analyses allowed for one client. */
  maxConcurrent: number;
  /** Global analyses accepted per minute across all clients. */
  globalPerMinute: number;
  /** Global analyses accepted per hour across all clients. */
  globalPerHour: number;
  /** Concurrent analyses allowed across all clients. */
  globalMaxConcurrent: number;
  /** Seconds an in-flight analysis lock is held before it expires on its own. */
  lockSeconds: number;
  /** Invalid access codes tolerated per client before a lockout. */
  accessCodeMaxFailures: number;
  /** Window for counting invalid access code attempts. */
  accessCodeFailureWindowSeconds: number;
  /** Key namespace, so several deployments can share one Redis database. */
  keyPrefix: string;
  /** Hard deadline for one Redis command, including the response body. */
  redisTimeoutMs: number;
  storeMode: RateLimitStoreMode;
}

export type StoreResolution =
  | {
      ok: true;
      store: RateLimitStore;
      /** True when a single-instance store is in use outside production. */
      developmentOnly: boolean;
    }
  | {
      ok: false;
      /** `memory-disallowed`: production asked for a single-instance store. */
      reason: "not-configured" | "unavailable" | "memory-disallowed";
    };

const DEFAULTS = {
  perMinute: 2,
  perHour: 10,
  cooldownSeconds: 15,
  maxConcurrent: 1,
  globalPerMinute: 6,
  globalPerHour: 60,
  globalMaxConcurrent: 2,
  // Longer than the 25s Gemini timeout so the lock always outlives the request.
  lockSeconds: 40,
  accessCodeMaxFailures: 5,
  accessCodeFailureWindowSeconds: 900,
  keyPrefix: "posturepet",
  redisTimeoutMs: 3_000,
} as const;

function readInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    console.warn(`[rate-limit] Ignoring invalid ${name}; using ${fallback}.`);
    return fallback;
  }
  return parsed;
}

export function readRateLimitConfig(env: NodeJS.ProcessEnv = process.env): RateLimitConfig {
  const mode = env.ANALYSIS_RATE_LIMIT_STORE?.trim().toLowerCase();
  const storeMode: RateLimitStoreMode =
    mode === "memory" || mode === "redis" || mode === "auto" ? mode : "auto";

  const prefix = env.ANALYSIS_RATE_LIMIT_KEY_PREFIX?.trim().replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 40);

  return {
    perMinute: readInteger(env, "ANALYSIS_RATE_LIMIT_PER_MINUTE", DEFAULTS.perMinute, 1, 1_000),
    perHour: readInteger(env, "ANALYSIS_RATE_LIMIT_PER_HOUR", DEFAULTS.perHour, 1, 100_000),
    cooldownSeconds: readInteger(env, "ANALYSIS_RATE_LIMIT_COOLDOWN_SECONDS", DEFAULTS.cooldownSeconds, 0, 3_600),
    maxConcurrent: readInteger(env, "ANALYSIS_RATE_LIMIT_MAX_CONCURRENT", DEFAULTS.maxConcurrent, 1, 100),
    globalPerMinute: readInteger(env, "ANALYSIS_GLOBAL_REQUESTS_PER_MINUTE", DEFAULTS.globalPerMinute, 1, 100_000),
    globalPerHour: readInteger(env, "ANALYSIS_GLOBAL_REQUESTS_PER_HOUR", DEFAULTS.globalPerHour, 1, 1_000_000),
    globalMaxConcurrent: readInteger(env, "ANALYSIS_GLOBAL_MAX_CONCURRENT", DEFAULTS.globalMaxConcurrent, 1, 1_000),
    lockSeconds: readInteger(env, "ANALYSIS_CONCURRENCY_LOCK_SECONDS", DEFAULTS.lockSeconds, 5, 300),
    accessCodeMaxFailures: readInteger(
      env,
      "ANALYSIS_ACCESS_CODE_MAX_FAILURES",
      DEFAULTS.accessCodeMaxFailures,
      1,
      1_000,
    ),
    accessCodeFailureWindowSeconds: readInteger(
      env,
      "ANALYSIS_ACCESS_CODE_FAILURE_WINDOW_SECONDS",
      DEFAULTS.accessCodeFailureWindowSeconds,
      60,
      86_400,
    ),
    keyPrefix: prefix && prefix.length > 0 ? prefix : DEFAULTS.keyPrefix,
    redisTimeoutMs: readInteger(
      env,
      "ANALYSIS_RATE_LIMIT_REDIS_TIMEOUT_MS",
      DEFAULTS.redisTimeoutMs,
      250,
      10_000,
    ),
    storeMode,
  };
}

/**
 * Stores are cached per configuration signature so counters survive between
 * requests on the same instance. A different prefix/URL selects a fresh store,
 * which keeps local tests isolated.
 */
const stores = new Map<string, RateLimitStore>();

function getCachedStore(signature: string, create: () => RateLimitStore): RateLimitStore {
  const existing = stores.get(signature);
  if (existing) return existing;
  const store = create();
  stores.set(signature, store);
  return store;
}

export function resolveRateLimitStore(
  config: RateLimitConfig,
  env: NodeJS.ProcessEnv = process.env,
): StoreResolution {
  const isProduction = env.NODE_ENV === "production";
  const restUrl = env.UPSTASH_REDIS_REST_URL?.trim();
  const restToken = env.UPSTASH_REDIS_REST_TOKEN?.trim();
  const hasCredentials = Boolean(restUrl && restToken);

  const wantsRedis = config.storeMode === "redis" || (config.storeMode === "auto" && hasCredentials);

  if (wantsRedis) {
    if (!hasCredentials) {
      // Explicitly configured for distributed limiting but missing credentials:
      // fail closed instead of quietly degrading to per-instance limits.
      return { ok: false, reason: "not-configured" };
    }
    const store = getCachedStore(
      `redis|${restUrl}|${config.keyPrefix}|${config.redisTimeoutMs}`,
      () =>
        new UpstashRateLimitStore({
          url: restUrl as string,
          token: restToken as string,
          prefix: config.keyPrefix,
          timeoutMs: config.redisTimeoutMs,
        }),
    );
    return { ok: true, store, developmentOnly: false };
  }

  if (isProduction) {
    if (config.storeMode === "memory") {
      // Refused, not degraded: serverless instances do not share memory, so a
      // per-instance limiter would let every client multiply its quota.
      console.error(
        "[rate-limit] ANALYSIS_RATE_LIMIT_STORE=memory is not supported in production; configure Upstash Redis.",
      );
      return { ok: false, reason: "memory-disallowed" };
    }
    // Auto mode without shared storage is not a reliable production limiter.
    return { ok: false, reason: "not-configured" };
  }

  const store = getCachedStore(`memory|${config.keyPrefix}`, () => new MemoryRateLimitStore());
  return { ok: true, store, developmentOnly: !isProduction };
}
