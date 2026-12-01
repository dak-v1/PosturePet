/** Request header carrying the user-entered analysis access code. */
export const ANALYSIS_ACCESS_CODE_HEADER = "x-analysis-access-code";

export type AnalysisStatus = "success" | "need_wider_photo";

export type SupportedImageMimeType = "image/jpeg" | "image/png" | "image/webp";

/** Validated input passed to the Gemini workspace analysis service. */
export interface WorkspaceAnalysisInput {
  /** Raw base64 image data (no data URL prefix). */
  image: string;
  mimeType: SupportedImageMimeType;
  constraints: string[];
  postureSummary: string;
}

/** JSON body accepted by POST /api/analyze. */
export interface AnalyzeRequest {
  image: string;
  mimeType: string;
  constraints?: string[];
  postureSummary?: string;
}

/** Successful JSON response returned by POST /api/analyze. */
export interface AnalyzeResponse {
  status: AnalysisStatus;
  priorityIssue: string;
  suggestion: string;
  petMessage: string;
  /** [yMin, xMin, yMax, xMax] normalised 0-1000, or [] when unavailable. */
  box_2d: number[];
}

/**
 * Machine-readable reason for a failed analysis. Clients use this to tell an
 * application rate limit apart from Gemini's own quota errors.
 */
export type AnalyzeErrorCode =
  | "validation_error"
  | "access_code_required"
  | "access_code_invalid"
  | "access_code_locked"
  | "rate_limited"
  | "rate_limit_unavailable"
  | "not_configured"
  | "upstream_quota"
  | "upstream_unavailable"
  | "timeout"
  | "analysis_failed"
  | "internal_error";

/** JSON body returned when the request cannot be processed. */
export interface AnalyzeErrorResponse {
  status: "error";
  error: string;
  code?: AnalyzeErrorCode;
  /** Present on 429 responses; mirrored in the Retry-After header. */
  retryAfterSeconds?: number;
}

/** JSON body returned by GET /api/analyze. Contains no secrets. */
export interface AnalyzeConfigResponse {
  accessCodeRequired: boolean;
}
