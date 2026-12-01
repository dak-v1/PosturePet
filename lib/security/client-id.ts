import { createHash } from "node:crypto";
import { isIP } from "node:net";

export type ClientIdentitySource = "vercel" | "trusted-header" | "development" | "unidentified";

export interface ClientIdentity {
  /**
   * Stable, privacy-preserving limiter key. The raw IP is never used as a key
   * or logged, so Redis only ever holds a truncated digest.
   */
  id: string;
  source: ClientIdentitySource;
}

const UNIDENTIFIED = "unidentified";
const MAX_HEADER_LENGTH = 100;

function hashClientId(ip: string): string {
  return `c_${createHash("sha256").update(ip, "utf8").digest("hex").slice(0, 24)}`;
}

/** Accepts only a bare IP (optionally bracketed IPv6); never a spoofable list. */
function firstIp(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const first = headerValue.split(",")[0]?.trim();
  if (!first || first.length > MAX_HEADER_LENGTH) return null;

  const bracketed = first.startsWith("[") ? first.slice(1, first.indexOf("]")) : null;
  const candidate = bracketed ?? first;
  return isIP(candidate) ? candidate : null;
}

/**
 * Derives a trustworthy client identifier for rate limiting.
 *
 * Vercel overwrites `x-forwarded-for` at the edge and exposes the client
 * address as `x-vercel-forwarded-for` / `x-real-ip`, so those are only trusted
 * when the app is actually running on Vercel (`VERCEL` is set). Any other
 * deployment must name the header its own proxy sets via
 * `ANALYSIS_TRUSTED_CLIENT_IP_HEADER`; arbitrary client-supplied forwarding
 * headers are never trusted in production.
 *
 * Outside production, `x-forwarded-for` is accepted so local testing and the
 * test suite can simulate distinct clients. When no trustworthy address is
 * available all callers share one bucket, which fails safe (stricter).
 */
export function getClientIdentity(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): ClientIdentity {
  const isProduction = env.NODE_ENV === "production";

  if (env.VERCEL) {
    const ip =
      firstIp(request.headers.get("x-vercel-forwarded-for")) ??
      firstIp(request.headers.get("x-real-ip"));
    if (ip) return { id: hashClientId(ip), source: "vercel" };
    return { id: UNIDENTIFIED, source: "unidentified" };
  }

  const trustedHeader = env.ANALYSIS_TRUSTED_CLIENT_IP_HEADER?.trim().toLowerCase();
  if (trustedHeader) {
    const ip = firstIp(request.headers.get(trustedHeader));
    if (ip) return { id: hashClientId(ip), source: "trusted-header" };
  }

  if (!isProduction) {
    const ip =
      firstIp(request.headers.get("x-forwarded-for")) ?? firstIp(request.headers.get("x-real-ip"));
    if (ip) return { id: hashClientId(ip), source: "development" };
  }

  return { id: UNIDENTIFIED, source: "unidentified" };
}
