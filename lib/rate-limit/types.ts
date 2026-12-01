/**
 * Shared primitives for the workspace-analysis rate limiter.
 *
 * The limiter is written against `RateLimitStore` so the same policy can run on
 * a single instance (bounded in-memory store, local development) or across
 * distributed serverless instances (Upstash Redis REST store, production).
 */

export type RateLimitStoreKind = "memory" | "redis";

/** Raised when the backing store cannot be reached or rejects a command. */
export class RateLimitStoreError extends Error {
  constructor(message = "The rate limit store is unavailable.") {
    super(message);
    this.name = "RateLimitStoreError";
  }
}

export interface RateLimitStore {
  readonly kind: RateLimitStoreKind;

  /**
   * Atomically increments a fixed-window counter and returns the new value.
   * The first increment sets the window TTL, so keys can never leak without one.
   */
  incrementWindow(key: string, windowSeconds: number): Promise<number>;

  /** Sets a value with a TTL only when the key is absent (atomic). */
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>;

  get(key: string): Promise<string | null>;

  /** Remaining lifetime in milliseconds: -2 when missing, -1 when it has no TTL. */
  ttlMs(key: string): Promise<number>;

  /**
   * Extends the key's TTL only when it still holds `value` (compare-and-refresh).
   * Returns false when the key is gone or belongs to another holder, so a
   * request can never revive a lock it has already lost.
   */
  refreshIfValue(key: string, value: string, ttlMs: number): Promise<boolean>;

  /** Deletes the key only when it still holds `value` (compare-and-delete). */
  releaseIfValue(key: string, value: string): Promise<void>;

  delete(key: string): Promise<void>;
}

export type RateLimitDenialReason =
  | "concurrent-request"
  | "global-concurrency"
  | "cooldown"
  | "per-minute"
  | "per-hour"
  | "global-budget";

export type RateLimitDecision =
  | { allowed: true; release: () => Promise<void> }
  | {
      allowed: false;
      reason: RateLimitDenialReason;
      retryAfterSeconds: number;
      message: string;
    };
