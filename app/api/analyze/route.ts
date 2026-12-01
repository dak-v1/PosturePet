import { analyzeWorkspace, WorkspaceAnalysisError } from "../../../lib/gemini";
import type {
  AnalyzeConfigResponse,
  AnalyzeErrorCode,
  AnalyzeErrorResponse,
  SupportedImageMimeType,
  WorkspaceAnalysisInput,
} from "../../../lib/analysis-types";
import { readRateLimitConfig, resolveRateLimitStore } from "../../../lib/rate-limit/config";
import {
  checkAccessCodeLockout,
  clearAccessCodeFailures,
  enforceAnalysisRateLimit,
  recordAccessCodeFailure,
} from "../../../lib/rate-limit";
import { RateLimitStoreError } from "../../../lib/rate-limit/types";
import { ACCESS_CODE_HEADER, readAccessCodeConfig, verifyAccessCode } from "../../../lib/security/access-code";
import { getClientIdentity } from "../../../lib/security/client-id";

export const runtime = "nodejs";
// The GET handler reports deployment configuration, so it must never be
// prerendered with build-time environment values.
export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_CONSTRAINTS = 10;
const MAX_CONSTRAINT_LENGTH = 200;
const MAX_POSTURE_SUMMARY_LENGTH = 1000;
const SUPPORTED_MIME_TYPES: readonly SupportedImageMimeType[] = [
  "image/jpeg",
  "image/png",
  "image/webp",
];

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

function jsonError(
  status: number,
  message: string,
  code?: AnalyzeErrorCode,
  retryAfterSeconds?: number,
): Response {
  const body: AnalyzeErrorResponse = { status: "error", error: message };
  if (code) body.code = code;
  if (retryAfterSeconds !== undefined) body.retryAfterSeconds = retryAfterSeconds;

  const headers = new Headers(NO_STORE_HEADERS);
  if (retryAfterSeconds !== undefined) headers.set("Retry-After", String(retryAfterSeconds));

  return Response.json(body, { status, headers });
}

async function readLimitedBody(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
    throw new HttpError(413, "The request is too large. Please upload a smaller image.");
  }
  if (!request.body) {
    throw new HttpError(400, "The request body is missing.");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REQUEST_BYTES) {
      await reader.cancel();
      throw new HttpError(413, "The request is too large. Please upload a smaller image.");
    }
    chunks.push(value);
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateImage(value: unknown, mimeType: unknown): {
  image: string;
  mimeType: SupportedImageMimeType;
} {
  if (typeof mimeType !== "string" || !SUPPORTED_MIME_TYPES.includes(mimeType as SupportedImageMimeType)) {
    throw new HttpError(400, "Unsupported image type. Please use a JPEG, PNG or WebP image.");
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpError(400, "An image is required.");
  }
  if (value.startsWith("data:") || /\s/.test(value)) {
    throw new HttpError(400, "The image must be raw base64 data without a data URL prefix.");
  }
  // Standard base64 only, correctly padded.
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new HttpError(400, "The image is not valid base64 data.");
  }

  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const decodedBytes = (value.length / 4) * 3 - padding;
  if (decodedBytes > MAX_IMAGE_BYTES) {
    throw new HttpError(413, "The image is too large. Please use an image under 2 MB.");
  }

  const buffer = Buffer.from(value, "base64");
  if (buffer.byteLength === 0) {
    throw new HttpError(400, "The image is not valid base64 data.");
  }
  if (buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new HttpError(413, "The image is too large. Please use an image under 2 MB.");
  }

  const expectedMimeType = mimeType as SupportedImageMimeType;
  if (!matchesImageSignature(buffer, expectedMimeType)) {
    throw new HttpError(400, "The image content does not match its declared image type.");
  }

  return { image: value, mimeType: expectedMimeType };
}

function matchesImageSignature(buffer: Buffer, mimeType: SupportedImageMimeType): boolean {
  switch (mimeType) {
    case "image/jpeg":
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case "image/png":
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case "image/webp":
      return (
        buffer.length >= 12 &&
        buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP"
      );
  }
}

function validateConstraints(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new HttpError(400, "Constraints must be an array of text values.");
  }
  if (value.length > MAX_CONSTRAINTS) {
    throw new HttpError(400, `Please supply at most ${MAX_CONSTRAINTS} constraints.`);
  }
  return value
    .filter((constraint): constraint is string => {
      if (typeof constraint !== "string") {
        throw new HttpError(400, "Constraints must be an array of text values.");
      }
      return constraint.trim().length > 0;
    })
    .map((constraint) => {
      const trimmed = constraint.trim();
      if (trimmed.length > MAX_CONSTRAINT_LENGTH) {
        throw new HttpError(
          400,
          `Each constraint must be at most ${MAX_CONSTRAINT_LENGTH} characters.`,
        );
      }
      return trimmed;
    });
}

function validatePostureSummary(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string") {
    throw new HttpError(400, "The posture summary must be text.");
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_POSTURE_SUMMARY_LENGTH) {
    throw new HttpError(
      400,
      `The posture summary must be at most ${MAX_POSTURE_SUMMARY_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function parseRequest(body: unknown): WorkspaceAnalysisInput {
  if (!isRecord(body)) {
    throw new HttpError(400, "The request body must be a JSON object.");
  }
  const { image, mimeType } = validateImage(body.image, body.mimeType);
  return {
    image,
    mimeType,
    constraints: validateConstraints(body.constraints),
    postureSummary: validatePostureSummary(body.postureSummary),
  };
}

/** Reports whether this deployment requires an access code. No secrets involved. */
export async function GET(): Promise<Response> {
  const accessCode = readAccessCodeConfig();
  const body: AnalyzeConfigResponse = { accessCodeRequired: accessCode.state === "required" };
  return Response.json(body, { headers: NO_STORE_HEADERS });
}

export async function POST(request: Request): Promise<Response> {
  let release: (() => Promise<void>) | null = null;

  try {
    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return jsonError(400, "The request must use Content-Type: application/json.", "validation_error");
    }

    // Fail closed: without a configured code in production, no analysis runs.
    const accessCode = readAccessCodeConfig();
    if (accessCode.state === "not-configured") {
      console.error("[analyze] ANALYSIS_ACCESS_CODE is not configured; refusing to analyse.");
      return jsonError(
        503,
        "Workspace analysis is not configured on this deployment.",
        "not_configured",
      );
    }

    const config = readRateLimitConfig();
    const resolution = resolveRateLimitStore(config);
    if (!resolution.ok) {
      console.error(
        `[analyze] No usable rate limit store (${resolution.reason}); refusing to call Gemini.`,
      );
      return jsonError(
        503,
        "Workspace analysis is temporarily unavailable. Please try again later.",
        "rate_limit_unavailable",
      );
    }

    const { store } = resolution;
    const now = Date.now();
    const { id: clientId } = getClientIdentity(request);

    try {
      if (accessCode.state === "required") {
        const lockout = await checkAccessCodeLockout({ clientId, config, store, now });
        if (lockout.locked) {
          return jsonError(
            429,
            "Too many incorrect access codes. Please wait before trying again.",
            "access_code_locked",
            lockout.retryAfterSeconds,
          );
        }

        const provided = request.headers.get(ACCESS_CODE_HEADER);
        if (!provided || provided.trim().length === 0) {
          return jsonError(
            401,
            "This deployment requires an analysis access code.",
            "access_code_required",
          );
        }

        if (!verifyAccessCode(provided, accessCode.code)) {
          const attempts = await recordAccessCodeFailure({ clientId, config, store, now });
          if (attempts >= config.accessCodeMaxFailures) {
            console.warn("[analyze] Repeated invalid access code attempts from one client.");
          }
          return jsonError(
            401,
            "That access code isn’t correct. Check it and try again.",
            "access_code_invalid",
          );
        }

        await clearAccessCodeFailures({ clientId, config, store, now });
      }

      const decision = await enforceAnalysisRateLimit({ clientId, config, store, now });
      if (!decision.allowed) {
        return jsonError(429, decision.message, "rate_limited", decision.retryAfterSeconds);
      }
      release = decision.release;
    } catch (error) {
      if (error instanceof RateLimitStoreError) {
        // Shared state is unreachable: reject rather than allow unmetered use.
        console.error("[analyze] Rate limit store failure; failing closed.");
        return jsonError(
          503,
          "Workspace analysis is temporarily unavailable. Please try again later.",
          "rate_limit_unavailable",
        );
      }
      throw error;
    }

    const rawBody = await readLimitedBody(request);

    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      return jsonError(400, "The request body is not valid JSON.", "validation_error");
    }

    const input = parseRequest(body);
    const analysis = await analyzeWorkspace(input);
    return Response.json(analysis, { headers: NO_STORE_HEADERS });
  } catch (error) {
    if (error instanceof HttpError) {
      return jsonError(error.status, error.message, "validation_error");
    }
    if (error instanceof WorkspaceAnalysisError) {
      return jsonError(error.httpStatus, error.message, error.code ?? "analysis_failed");
    }
    console.error("[analyze] Unexpected error while handling the request.");
    return jsonError(500, "Workspace analysis failed. Please try again.", "internal_error");
  } finally {
    if (release) {
      try {
        await release();
      } catch {
        console.error("[analyze] Failed to release the analysis concurrency lock.");
      }
    }
  }
}
