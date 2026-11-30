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

/** JSON body returned when the request cannot be processed. */
export interface AnalyzeErrorResponse {
  status: "error";
  error: string;
}
