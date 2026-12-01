import { createHash, timingSafeEqual } from "node:crypto";
import { ANALYSIS_ACCESS_CODE_HEADER } from "../analysis-types";

/** Header carrying the user-entered access code. Never a cookie, never persisted. */
export const ACCESS_CODE_HEADER = ANALYSIS_ACCESS_CODE_HEADER;

const MAX_CODE_LENGTH = 256;

export type AccessCodeConfig =
  /** A code is configured and every analysis request must present it. */
  | { state: "required"; code: string }
  /** Local development explicitly opted out of access code protection. */
  | { state: "disabled" }
  /** No code configured outside the development opt-out: fail closed. */
  | { state: "not-configured" };

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Reads the server-only access code configuration.
 *
 * `ANALYSIS_ACCESS_CODE` is read from `process.env` on the server and is never
 * prefixed with `NEXT_PUBLIC_`, so it cannot end up in a client bundle.
 *
 * - Configured code: protection is always on, in every environment.
 * - No code in development: protection can only be skipped when
 *   `ANALYSIS_DISABLE_ACCESS_CODE=1` is set explicitly.
 * - No code in production: fail closed (the route refuses to call Gemini).
 */
export function readAccessCodeConfig(env: NodeJS.ProcessEnv = process.env): AccessCodeConfig {
  const code = env.ANALYSIS_ACCESS_CODE?.trim() ?? "";
  if (code.length > 0) {
    if (env.NODE_ENV === "production" && code.length < 8) {
      console.warn(
        "[security] ANALYSIS_ACCESS_CODE is shorter than 8 characters. Use a longer shared code for the deployment.",
      );
    }
    return { state: "required", code };
  }

  if (env.NODE_ENV !== "production" && env.ANALYSIS_DISABLE_ACCESS_CODE === "1") {
    return { state: "disabled" };
  }

  return { state: "not-configured" };
}

/**
 * Constant-time comparison of the supplied and configured access codes.
 *
 * Both values are hashed first so `timingSafeEqual` always compares digests of
 * equal length. That avoids leaking the configured code's length and avoids
 * throwing on mismatched lengths.
 */
export function verifyAccessCode(provided: string | null | undefined, expected: string): boolean {
  if (typeof provided !== "string") return false;
  const candidate = provided.trim();
  if (candidate.length === 0 || candidate.length > MAX_CODE_LENGTH) return false;
  return timingSafeEqual(sha256(candidate), sha256(expected));
}
