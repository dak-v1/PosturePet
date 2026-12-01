import type { SupportedImageMimeType } from "./analysis-types";

/** Backend hard limit for decoded image bytes. */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
/** Local compression target; comfortably below the backend limit. */
export const TARGET_BYTES = 1 * 1024 * 1024;
export const MAX_DIMENSION = 1600;
export const MAX_INPUT_BYTES = 25 * 1024 * 1024;

export const ACCEPTED_IMAGE_TYPES: readonly SupportedImageMimeType[] = [
  "image/jpeg",
  "image/png",
  "image/webp",
];

export const ACCEPT_ATTRIBUTE = ACCEPTED_IMAGE_TYPES.join(",");

const QUALITIES = [0.85, 0.72, 0.6, 0.5];
const MAX_ATTEMPTS = 14;
const EXTENSION_TYPES: Record<string, SupportedImageMimeType> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

export interface CompressedImage {
  /** Compressed JPEG that is shown in the preview and submitted to the API. */
  blob: Blob;
  /** Raw base64 (no data URL prefix), ready for POST /api/analyze. */
  base64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
}

export class ImageCompressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageCompressionError";
  }
}

function resolveMimeType(file: File): SupportedImageMimeType | null {
  if (ACCEPTED_IMAGE_TYPES.includes(file.type as SupportedImageMimeType)) {
    return file.type as SupportedImageMimeType;
  }
  // Some systems report an empty MIME type; fall back to the extension.
  const extension = file.name.split(".").pop()?.toLowerCase();
  return extension ? EXTENSION_TYPES[extension] ?? null : null;
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  dispose: () => void;
}

async function decodeImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        dispose: () => bitmap.close(),
      };
    } catch {
      // Fall through to the <img> decoder below.
    }
  }

  const url = URL.createObjectURL(file);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch {
    URL.revokeObjectURL(url);
    throw new ImageCompressionError(
      "This photo could not be opened. Try a different JPEG, PNG or WebP image.",
    );
  }

  return {
    source: image,
    width: image.naturalWidth,
    height: image.naturalHeight,
    dispose: () => URL.revokeObjectURL(url),
  };
}

function canvasToBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new ImageCompressionError("The photo could not be compressed on this device."));
      },
      "image/jpeg",
      quality,
    );
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(new ImageCompressionError("The photo could not be prepared for analysis."));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new ImageCompressionError("The photo could not be prepared for analysis."));
        return;
      }
      const comma = result.indexOf(",");
      if (comma === -1) {
        reject(new ImageCompressionError("The photo could not be prepared for analysis."));
        return;
      }
      resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(blob);
  });
}

/**
 * Decodes, downsizes and re-encodes a photo entirely in the browser.
 * Output is always JPEG, at most 1600px on the longest side and below 1 MB
 * when the image allows it, which keeps the request under the backend limits.
 */
export async function compressImage(file: File): Promise<CompressedImage> {
  if (!resolveMimeType(file)) {
    throw new ImageCompressionError("Please choose a JPEG, PNG or WebP photo.");
  }
  if (file.size === 0) {
    throw new ImageCompressionError("That file is empty. Please choose a photo.");
  }
  if (file.size > MAX_INPUT_BYTES) {
    throw new ImageCompressionError("That photo is too large. Please choose one under 25 MB.");
  }

  const decoded = await decodeImage(file);
  try {
    if (!decoded.width || !decoded.height) {
      throw new ImageCompressionError("That photo has no readable image data.");
    }

    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) {
      throw new ImageCompressionError("Image compression is not available in this browser.");
    }
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";

    let scale = Math.min(1, MAX_DIMENSION / Math.max(decoded.width, decoded.height));
    let qualityIndex = 0;
    let lastBlob: Blob | null = null;
    let width = 0;
    let height = 0;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      width = Math.max(1, Math.round(decoded.width * scale));
      height = Math.max(1, Math.round(decoded.height * scale));
      canvas.width = width;
      canvas.height = height;
      context.clearRect(0, 0, width, height);
      context.drawImage(decoded.source, 0, 0, width, height);

      const blob = await canvasToBlob(canvas, QUALITIES[qualityIndex]);
      lastBlob = blob;

      if (blob.size <= TARGET_BYTES) {
        const base64 = await blobToBase64(blob);
        return { blob, base64, mimeType: "image/jpeg", width, height };
      }

      if (qualityIndex < QUALITIES.length - 1) {
        qualityIndex += 1;
      } else {
        qualityIndex = 0;
        scale *= 0.85;
      }
    }

    if (lastBlob && lastBlob.size <= MAX_UPLOAD_BYTES) {
      const base64 = await blobToBase64(lastBlob);
      return { blob: lastBlob, base64, mimeType: "image/jpeg", width, height };
    }

    throw new ImageCompressionError("This photo could not be compressed small enough.");
  } finally {
    decoded.dispose();
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
