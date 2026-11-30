import { analyzeWorkspace, WorkspaceAnalysisError } from "../../../lib/gemini";
import type {
  AnalyzeErrorResponse,
  SupportedImageMimeType,
  WorkspaceAnalysisInput,
} from "../../../lib/analysis-types";

export const runtime = "nodejs";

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

function jsonError(status: number, message: string): Response {
  const body: AnalyzeErrorResponse = { status: "error", error: message };
  return Response.json(body, { status });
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

export async function POST(request: Request): Promise<Response> {
  try {
    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return jsonError(400, "The request must use Content-Type: application/json.");
    }

    const rawBody = await readLimitedBody(request);

    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      return jsonError(400, "The request body is not valid JSON.");
    }

    const input = parseRequest(body);
    const analysis = await analyzeWorkspace(input);
    return Response.json(analysis);
  } catch (error) {
    if (error instanceof HttpError) {
      return jsonError(error.status, error.message);
    }
    if (error instanceof WorkspaceAnalysisError) {
      return jsonError(error.httpStatus, error.message);
    }
    console.error("[analyze] Unexpected error while handling the request.");
    return jsonError(500, "Workspace analysis failed. Please try again.");
  }
}
