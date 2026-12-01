import { randomUUID } from "node:crypto";
import type { RateLimitConfig } from "./config";
import type { RateLimitDecision, RateLimitDenialReason, RateLimitStore } from "./types";

const CLIENT_LOCK_BASE = "lock:client";
const GLOBAL_LOCK_BASE = "lock:global";

interface EnforceOptions {
  clientId: string;
  config: RateLimitConfig;
  store: RateLimitStore;
  /** Injectable clock so tests can control time deterministically. */
  now?: number;
  token?: string;
  /** Injectable heartbeat interval (tests); production uses a third of the TTL. */
  lockHeartbeatMs?: number;
}

interface HeldLock {
  key: string;
  /** Unique per request and per slot: compare-and-delete/refresh matches it. */
  value: string;
}

function clampSeconds(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.ceil(value / 1000));
}

function secondsUntilWindowEnd(now: number, windowMs: number): number {
  return Math.max(1, Math.ceil((windowMs - (now % windowMs)) / 1000));
}

function windowBucket(now: number, windowMs: number): number {
  return Math.floor(now / windowMs);
}

/**
 * Takes one of `slots` numbered locks, atomically.
 *
 * Each slot is claimed with `SET NX PX`, which Redis applies atomically, so two
 * serverless instances racing for the last slot can never both win. The scan
 * across slots is not itself atomic, which is safe: a lost race simply moves on
 * to the next slot, and the per-slot acquisition is what enforces the cap.
 */
async function acquireSlot({
  store,
  baseKey,
  slots,
  token,
  ttlMs,
}: {
  store: RateLimitStore;
  baseKey: string;
  slots: number;
  token: string;
  ttlMs: number;
}): Promise<{ held: HeldLock | null; retryAfterMs: number }> {
  for (let slot = 0; slot < slots; slot += 1) {
    const key = `${baseKey}:${slot}`;
    const value = `${token}:${slot}`;
    if (await store.setIfAbsent(key, value, ttlMs)) {
      return { held: { key, value }, retryAfterMs: 0 };
    }
  }

  // Every slot is busy: report the soonest one to free up.
  let soonest = Number.POSITIVE_INFINITY;
  for (let slot = 0; slot < slots; slot += 1) {
    const ttl = await store.ttlMs(`${baseKey}:${slot}`);
    if (ttl > 0 && ttl < soonest) soonest = ttl;
  }
  return { held: null, retryAfterMs: Number.isFinite(soonest) ? soonest : ttlMs };
}

/**
 * Applies the full analysis rate-limit policy.
 *
 * Order matters:
 *   1. per-client concurrency slot (also prevents parallel Gemini calls),
 *   2. global concurrency slot (protects the shared quota),
 *   3. cooldown between accepted requests,
 *   4. fixed-window counters (per client, then global).
 *
 * Every lock acquired before a denial is released again, and the caller must
 * call `release()` in a `finally` block so a success, an error or a timeout all
 * free the lock. While the request runs, a heartbeat extends the locks with a
 * compare-and-refresh, so a slow request cannot silently lose its slot and let
 * the cap be exceeded. Locks also expire in Redis on their own, so a crashed
 * instance cannot leave one behind forever.
 */
export async function enforceAnalysisRateLimit({
  clientId,
  config,
  store,
  now = Date.now(),
  token = randomUUID(),
  lockHeartbeatMs,
}: EnforceOptions): Promise<RateLimitDecision> {
  const lockTtlMs = config.lockSeconds * 1000;
  const held: HeldLock[] = [];
  let stopHeartbeat: (() => void) | null = null;

  const releaseAll = async (): Promise<void> => {
    const locks = held.splice(0, held.length);
    // Lock cleanup must never turn a response into an error, and each release
    // only deletes a key that still holds this request's unique token.
    await Promise.allSettled(locks.map((lock) => store.releaseIfValue(lock.key, lock.value)));
  };

  const clientLock = await acquireSlot({
    store,
    baseKey: `${CLIENT_LOCK_BASE}:${clientId}`,
    slots: config.maxConcurrent,
    token: `${token}:client`,
    ttlMs: lockTtlMs,
  });

  if (!clientLock.held) {
    return {
      allowed: false,
      reason: "concurrent-request",
      retryAfterSeconds: Math.min(config.lockSeconds, clampSeconds(clientLock.retryAfterMs, 2)),
      message:
        "An analysis is already running for this connection. Wait for it to finish, then try again.",
    };
  }
  held.push(clientLock.held);

  // From here on a lock may be held, so every exit path releases it:
  // a denial, a store failure, a thrown error, or the caller's `finally`.
  try {
    const globalLock = await acquireSlot({
      store,
      baseKey: GLOBAL_LOCK_BASE,
      slots: config.globalMaxConcurrent,
      token: `${token}:global`,
      ttlMs: lockTtlMs,
    });

    if (!globalLock.held) {
      await releaseAll();
      return {
        allowed: false,
        reason: "global-concurrency",
        retryAfterSeconds: Math.min(config.lockSeconds, clampSeconds(globalLock.retryAfterMs, 2)),
        message: "The workspace coach is busy with other analyses. Please try again in a moment.",
      };
    }
    held.push(globalLock.held);

    stopHeartbeat = startLockHeartbeat({
      store,
      held,
      ttlMs: lockTtlMs,
      intervalMs: lockHeartbeatMs,
    });
    const release = async (): Promise<void> => {
      stopHeartbeat?.();
      stopHeartbeat = null;
      await releaseAll();
    };

    const deny = async (
      reason: RateLimitDenialReason,
      retryAfterSeconds: number,
      message: string,
    ): Promise<RateLimitDecision> => {
      await release();
      return { allowed: false, reason, retryAfterSeconds, message };
    };

    if (config.cooldownSeconds > 0) {
      const cooldownKey = `cooldown:${clientId}`;
      const firstInWindow = await store.setIfAbsent(
        cooldownKey,
        String(now),
        config.cooldownSeconds * 1000,
      );
      if (!firstInWindow) {
        const remaining = await store.ttlMs(cooldownKey);
        const retryAfterSeconds = Math.min(
          config.cooldownSeconds,
          clampSeconds(remaining, config.cooldownSeconds),
        );
        return deny(
          "cooldown",
          retryAfterSeconds,
          `You’re analysing photos too quickly. Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}.`,
        );
      }
    }

    const minuteWindowMs = 60_000;
    const hourWindowMs = 3_600_000;

    const minuteKey = `count:min:${clientId}:${windowBucket(now, minuteWindowMs)}`;
    const minuteCount = await store.incrementWindow(minuteKey, 65);
    if (minuteCount > config.perMinute) {
      return deny(
        "per-minute",
        secondsUntilWindowEnd(now, minuteWindowMs),
        "You’ve reached the analysis limit for this minute. Please wait before trying again.",
      );
    }

    const hourKey = `count:hour:${clientId}:${windowBucket(now, hourWindowMs)}`;
    const hourCount = await store.incrementWindow(hourKey, 3_700);
    if (hourCount > config.perHour) {
      return deny(
        "per-hour",
        secondsUntilWindowEnd(now, hourWindowMs),
        "You’ve reached the hourly analysis limit. Please try again later.",
      );
    }

    const globalMinuteKey = `count:global:min:${windowBucket(now, minuteWindowMs)}`;
    const globalMinuteCount = await store.incrementWindow(globalMinuteKey, 65);
    if (globalMinuteCount > config.globalPerMinute) {
      return deny(
        "global-budget",
        secondsUntilWindowEnd(now, minuteWindowMs),
        "Workspace analysis is at its shared limit right now. Please try again in a moment.",
      );
    }

    const globalHourKey = `count:global:hour:${windowBucket(now, hourWindowMs)}`;
    const globalHourCount = await store.incrementWindow(globalHourKey, 3_700);
    if (globalHourCount > config.globalPerHour) {
      return deny(
        "global-budget",
        secondsUntilWindowEnd(now, hourWindowMs),
        "Workspace analysis has reached its shared budget. Please try again later.",
      );
    }

    return { allowed: true, release };
  } catch (error) {
    // Includes store failures: never leave a lock or heartbeat behind.
    stopHeartbeat?.();
    stopHeartbeat = null;
    await releaseAll();
    throw error;
  }
}

/**
 * Keeps this request's locks alive while it works. The refresh is a
 * compare-and-refresh, so once a lock has expired and another instance claimed
 * the slot, the stale request can only fail to extend it — never overwrite it.
 */
function startLockHeartbeat({
  store,
  held,
  ttlMs,
  intervalMs,
}: {
  store: RateLimitStore;
  held: HeldLock[];
  ttlMs: number;
  intervalMs?: number;
}): () => void {
  const heartbeatMs =
    intervalMs === undefined ? Math.max(1_000, Math.floor(ttlMs / 3)) : Math.max(10, Math.floor(intervalMs));
  const timer = setInterval(() => {
    if (held.length === 0) return;
    for (const lock of held) {
      void store.refreshIfValue(lock.key, lock.value, ttlMs).catch(() => {
        // A transient refresh failure is not fatal: the lock still has its TTL
        // and the next tick retries.
      });
    }
  }, heartbeatMs);
  // Never keep a serverless invocation (or a test process) alive just for this.
  timer.unref?.();
  return () => clearInterval(timer);
}

export interface AccessCodeLockout {
  locked: boolean;
  retryAfterSeconds: number;
}

function accessCodeFailureKey(clientId: string, now: number, windowSeconds: number): string {
  return `authfail:${clientId}:${windowBucket(now, windowSeconds * 1000)}`;
}

/** Read-only check; call before verifying a supplied access code. */
export async function checkAccessCodeLockout({
  clientId,
  config,
  store,
  now = Date.now(),
}: {
  clientId: string;
  config: RateLimitConfig;
  store: RateLimitStore;
  now?: number;
}): Promise<AccessCodeLockout> {
  const key = accessCodeFailureKey(clientId, now, config.accessCodeFailureWindowSeconds);
  const count = Number((await store.get(key)) ?? 0);
  if (!Number.isFinite(count) || count < config.accessCodeMaxFailures) {
    return { locked: false, retryAfterSeconds: 0 };
  }
  const remaining = await store.ttlMs(key);
  return {
    locked: true,
    retryAfterSeconds: Math.min(
      config.accessCodeFailureWindowSeconds,
      clampSeconds(remaining, config.accessCodeFailureWindowSeconds),
    ),
  };
}

/** Records one invalid access code attempt, returning the window count. */
export async function recordAccessCodeFailure({
  clientId,
  config,
  store,
  now = Date.now(),
}: {
  clientId: string;
  config: RateLimitConfig;
  store: RateLimitStore;
  now?: number;
}): Promise<number> {
  const key = accessCodeFailureKey(clientId, now, config.accessCodeFailureWindowSeconds);
  return store.incrementWindow(key, config.accessCodeFailureWindowSeconds + 5);
}

/** Clears failures for a client after a successful verification. */
export async function clearAccessCodeFailures({
  clientId,
  config,
  store,
  now = Date.now(),
}: {
  clientId: string;
  config: RateLimitConfig;
  store: RateLimitStore;
  now?: number;
}): Promise<void> {
  const key = accessCodeFailureKey(clientId, now, config.accessCodeFailureWindowSeconds);
  await store.delete(key);
}
