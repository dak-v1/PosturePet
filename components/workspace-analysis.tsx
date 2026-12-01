"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
} from "react";
import { ANALYSIS_ACCESS_CODE_HEADER, type AnalyzeResponse } from "../lib/analysis-types";
import {
  ACCEPT_ATTRIBUTE,
  formatBytes,
  ImageCompressionError,
  MAX_UPLOAD_BYTES,
  compressImage,
} from "../lib/image-compression";
import { COMPARISON_SECONDS, type Comparison } from "../lib/lean-comparison";
import {
  MOCK_ANALYSIS_ENABLED,
  MOCK_NOTICE,
  MOCK_SCENARIOS,
  runMockAnalysis,
  type MockScenario,
} from "../lib/mock-analysis";
import { Rabbit } from "./rabbit";
import styles from "./workspace-analysis.module.css";

const CONSTRAINT_OPTIONS = [
  "Laptop only",
  "Zero budget",
  "No external keyboard or mouse",
  "Fixed-height chair",
  "Limited desk space",
  "No external monitor",
] as const;

const MAX_CONSTRAINTS = 10;
const MAX_CONSTRAINT_LENGTH = 200;
const MAX_POSTURE_SUMMARY_LENGTH = 1000;

export type WorkspaceActionState =
  | "no-session"
  | "starting"
  | "needs-calibration"
  | "calibrating"
  | "needs-frame"
  | "paused"
  | "interrupted"
  | "baseline"
  | "ready"
  | "measuring"
  | "complete";

export interface WorkspaceSessionAction {
  state: WorkspaceActionState;
  beforeSeconds: number;
  afterSeconds: number;
  result: Comparison["result"];
  onStartSession: () => void;
  onGuideCalibration: () => void;
  onViewSession: () => void;
  onTried: () => void;
  onViewComparison: () => void;
}

interface SelectedPhoto {
  base64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  name: string;
  bytes: number;
  /** Object URL of the same compressed blob that is submitted. */
  url: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Returns a valid [yMin, xMin, yMax, xMax] box or [] when unusable. */
function normalizeBox(value: unknown): number[] {
  if (!Array.isArray(value) || value.length !== 4) return [];
  if (!value.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1000)) {
    return [];
  }
  const [yMin, xMin, yMax, xMax] = value as [number, number, number, number];
  if (yMin >= yMax || xMin >= xMax) return [];
  return [yMin, xMin, yMax, xMax];
}

function parseAnalysis(value: unknown): AnalyzeResponse | null {
  if (!isRecord(value)) return null;
  const status = value.status;
  if (status !== "success" && status !== "need_wider_photo") return null;
  const priorityIssue = readText(value.priorityIssue);
  const suggestion = readText(value.suggestion);
  const petMessage = readText(value.petMessage);
  if (!priorityIssue || !suggestion || !petMessage) return null;
  return {
    status,
    priorityIssue,
    suggestion,
    petMessage,
    box_2d: status === "success" ? normalizeBox(value.box_2d) : [],
  };
}

function boxPosition(box: number[]): CSSProperties | null {
  const normalized = normalizeBox(box);
  if (normalized.length !== 4) return null;
  const [yMin, xMin, yMax, xMax] = normalized;
  return {
    top: `${yMin / 10}%`,
    left: `${xMin / 10}%`,
    width: `${(xMax - xMin) / 10}%`,
    height: `${(yMax - yMin) / 10}%`,
  };
}

function describeError(status: number, serverMessage?: string, code?: string): string {
  if (status === 401) {
    return code === "access_code_required"
      ? "Enter the analysis access code to analyse this photo."
      : "That access code isn’t correct. Check it and try again.";
  }
  if (status === 400) {
    return serverMessage || "That photo couldn’t be analysed. Try a different photograph.";
  }
  if (status === 413) {
    return serverMessage || "That photo is too large to upload. Please choose a smaller photo.";
  }
  if (status === 429) {
    // Application rate limiting is reported with a machine-readable code; a
    // bare 429 comes from Gemini’s own quota and is phrased differently.
    if (code === "rate_limited" || code === "access_code_locked") {
      return serverMessage || "You’ve reached the analysis limit. Please wait before trying again.";
    }
    return "The AI coach is receiving too many requests right now. Wait a moment, then try again.";
  }
  if (status === 502) {
    return "The AI coach couldn’t complete the analysis. Please try again.";
  }
  if (status === 503) {
    if (code === "rate_limit_unavailable" || code === "not_configured") {
      return serverMessage || "Workspace analysis is temporarily unavailable. Try again later.";
    }
    return "The AI coach is temporarily overloaded. Please try again shortly.";
  }
  if (status === 504) {
    return "The analysis took too long. Please try again.";
  }
  return serverMessage || "Workspace analysis failed. Please try again.";
}

function readServerError(value: unknown): string | undefined {
  if (isRecord(value) && typeof value.error === "string") return value.error;
  return undefined;
}

function readErrorCode(value: unknown): string | undefined {
  if (isRecord(value) && typeof value.code === "string") return value.code;
  return undefined;
}

/** Retry-After is either delay-seconds or an HTTP date. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    const remaining = Math.ceil((date - Date.now()) / 1000);
    if (remaining > 0) return remaining;
  }
  return undefined;
}

export default function WorkspaceAnalysis({
  postureSummary = "",
  sessionAction,
}: {
  /** Real posture summary from the on-device session; empty when unavailable. */
  postureSummary?: string;
  /** Live session state plus actions that drive Person A's comparison flow. */
  sessionAction: WorkspaceSessionAction;
}) {
  const titleId = useId();
  const consentId = useId();
  const customId = useId();
  const accessCodeId = useId();
  const [photo, setPhoto] = useState<SelectedPhoto | null>(null);
  const [isCompressing, setIsCompressing] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysis, setAnalysis] = useState<AnalyzeResponse | null>(null);
  const [error, setError] = useState("");
  const [compressionError, setCompressionError] = useState("");
  const [consent, setConsent] = useState(false);
  const [selectedConstraints, setSelectedConstraints] = useState<string[]>([]);
  const [customConstraint, setCustomConstraint] = useState("");
  const [mockScenario, setMockScenario] = useState<MockScenario>("success");
  // Held in memory only: never written to localStorage, cookies or the URL.
  const [accessCode, setAccessCode] = useState("");
  const [accessCodeRequired, setAccessCodeRequired] = useState(false);
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [clock, setClock] = useState(() => Date.now());

  const requestRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const compressionRef = useRef(0);
  const accessCodeRef = useRef<HTMLInputElement | null>(null);

  // Release the preview URL when the photo changes or the component unmounts.
  useEffect(() => {
    if (!photo) return;
    const url = photo.url;
    return () => URL.revokeObjectURL(url);
  }, [photo]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // The server reports whether this deployment requires an access code, so the
  // field only appears when it is actually needed. No secret is exposed.
  useEffect(() => {
    if (MOCK_ANALYSIS_ENABLED) return;
    const controller = new AbortController();
    fetch("/api/analyze", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => (response.ok ? ((await response.json()) as unknown) : null))
      .then((payload) => {
        if (isRecord(payload) && typeof payload.accessCodeRequired === "boolean") {
          setAccessCodeRequired(payload.accessCodeRequired);
        }
      })
      .catch(() => {
        // Harmless: the analysis request itself returns 401 and reveals the field.
      });
    return () => controller.abort();
  }, []);

  // Ticks down the Retry-After countdown and re-enables the action when it ends.
  useEffect(() => {
    if (retryAt === null) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setClock(current);
      if (current >= retryAt) setRetryAt(null);
    }, 500);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  const retrySeconds = retryAt === null ? 0 : Math.max(0, Math.ceil((retryAt - clock) / 1000));

  function cancelPending() {
    requestRef.current += 1;
    compressionRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setIsAnalyzing(false);
    setIsCompressing(false);
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    cancelPending();
    const token = ++compressionRef.current;
    setError("");
    setCompressionError("");
    setIsCompressing(true);

    try {
      const compressed = await compressImage(file);
      if (token !== compressionRef.current) return;
      // Keep the previous photo (and its consent) until the new one is ready.
      setPhoto({
        base64: compressed.base64,
        mimeType: compressed.mimeType,
        width: compressed.width,
        height: compressed.height,
        name: file.name,
        bytes: compressed.blob.size,
        url: URL.createObjectURL(compressed.blob),
      });
      setAnalysis(null);
      setConsent(false);
    } catch (cause) {
      if (token !== compressionRef.current) return;
      setCompressionError(
        cause instanceof ImageCompressionError
          ? cause.message
          : "This photo couldn’t be prepared. Try a different JPEG, PNG or WebP image.",
      );
    } finally {
      if (token === compressionRef.current) setIsCompressing(false);
    }
  }

  function removePhoto() {
    cancelPending();
    setPhoto(null);
    setAnalysis(null);
    setError("");
    setCompressionError("");
    setConsent(false);
  }

  function toggleConstraint(constraint: string) {
    setSelectedConstraints((current) =>
      current.includes(constraint)
        ? current.filter((item) => item !== constraint)
        : [...current, constraint],
    );
  }

  async function handleAnalyze() {
    if (!photo || !consent || isAnalyzing || isCompressing || retrySeconds > 0) return;
    if (photo.bytes > MAX_UPLOAD_BYTES) {
      setError("That photo is too large to upload. Please choose a smaller photo.");
      return;
    }
    if (accessCodeRequired && accessCode.trim().length === 0) {
      setError("Enter the analysis access code before analysing this photo.");
      accessCodeRef.current?.focus();
      return;
    }

    const requestId = ++requestRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setIsAnalyzing(true);
    setError("");
    setAnalysis(null);
    setRetryAt(null);

    const constraints = [...selectedConstraints, customConstraint.trim()]
      .filter(Boolean)
      .slice(0, MAX_CONSTRAINTS);

    try {
      let result: AnalyzeResponse;

      if (MOCK_ANALYSIS_ENABLED) {
        const mock = await runMockAnalysis(mockScenario, controller.signal);
        if (requestId !== requestRef.current) return;
        if (!mock.ok) {
          setError(describeError(mock.status, mock.error));
          return;
        }
        result = mock.analysis;
      } else {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        const code = accessCode.trim();
        if (code.length > 0) headers[ANALYSIS_ACCESS_CODE_HEADER] = code;

        const response = await fetch("/api/analyze", {
          method: "POST",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            image: photo.base64,
            mimeType: photo.mimeType,
            constraints,
            postureSummary: postureSummary.trim().slice(0, MAX_POSTURE_SUMMARY_LENGTH),
          }),
        });

        const payload: unknown = await response.json().catch(() => null);
        if (requestId !== requestRef.current) return;

        if (!response.ok) {
          if (response.status === 401) {
            // Reveal the field (if the config check did not) and let the user fix it.
            setAccessCodeRequired(true);
            window.requestAnimationFrame(() => accessCodeRef.current?.focus());
          }
          if (response.status === 429) {
            const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
            if (retryAfter) {
              setClock(Date.now());
              setRetryAt(Date.now() + retryAfter * 1000);
            }
          }
          setError(describeError(response.status, readServerError(payload), readErrorCode(payload)));
          return;
        }

        const parsed = parseAnalysis(payload);
        if (!parsed) {
          setError("The AI coach returned an unexpected response. Please try again.");
          return;
        }
        result = parsed;
      }

      if (requestId !== requestRef.current) return;
      setAnalysis(result);
    } catch (cause) {
      if (requestId !== requestRef.current) return;
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setError("Couldn’t reach the workspace analysis service. Check your connection and try again.");
    } finally {
      if (requestId === requestRef.current) {
        setIsAnalyzing(false);
        abortRef.current = null;
      }
    }
  }

  const overlay = analysis?.status === "success" ? boxPosition(analysis.box_2d) : null;
  const canAnalyze = Boolean(photo) && consent && !isAnalyzing && !isCompressing;
  const customLength = customConstraint.length;

  function filePicker(label: string, variant: "primary" | "secondary" | "quiet") {
    return (
      <label className={`${styles.fileButton} ${styles[`fileButton_${variant}`]}`}>
        <span>{label}</span>
        <input
          type="file"
          accept={ACCEPT_ATTRIBUTE}
          onChange={handleFile}
          className={styles.fileInput}
          aria-label={label}
        />
      </label>
    );
  }

  /** State-aware action that drives Person A's existing comparison flow. */
  function renderSessionAction() {
    const before = Math.min(sessionAction.beforeSeconds, COMPARISON_SECONDS);
    const after = Math.min(sessionAction.afterSeconds, COMPARISON_SECONDS);

    switch (sessionAction.state) {
      case "no-session":
        return (
          <>
            <button type="button" className="button primary" onClick={sessionAction.onStartSession}>
              Start focus session
            </button>
            <p className={styles.note}>
              Start a session first so your pet can record a before measurement for this
              adjustment.
            </p>
          </>
        );
      case "starting":
        return (
          <>
            <button type="button" className="button primary" disabled aria-busy="true">
              Starting camera…
            </button>
            <p className={styles.note} role="status">
              Allow camera access to continue.
            </p>
          </>
        );
      case "needs-calibration":
        return (
          <>
            <button
              type="button"
              className="button primary"
              onClick={sessionAction.onGuideCalibration}
            >
              Go to calibration
            </button>
            <p className={styles.note}>
              Calibration is needed before the before-and-after comparison can start.
            </p>
          </>
        );
      case "calibrating":
        return (
          <>
            <button type="button" className="button primary" disabled aria-busy="true">
              Calibrating…
            </button>
            <p className={styles.note} role="status">
              Sit comfortably and hold still for about two seconds.
            </p>
          </>
        );
      case "needs-frame":
        return (
          <>
            <button type="button" className="button primary" onClick={sessionAction.onViewSession}>
              Return to camera
            </button>
            <p className={styles.note}>
              Bring your face and both shoulders into view to keep recording the baseline.
            </p>
          </>
        );
      case "paused":
        return (
          <>
            <button type="button" className="button primary" onClick={sessionAction.onViewSession}>
              Return to session
            </button>
            <p className={styles.note}>Tracking is paused while this tab is in the background.</p>
          </>
        );
      case "interrupted":
        return (
          <>
            <button type="button" className="button primary" onClick={sessionAction.onStartSession}>
              Restart focus session
            </button>
            <p className={styles.note}>
              The camera session stopped, so tracking needs to restart before comparing.
            </p>
          </>
        );
      case "baseline":
        return (
          <>
            <label className={styles.progress}>
              <span>Recording baseline</span>
              <span>
                {before} / {COMPARISON_SECONDS}s
              </span>
              <progress max={COMPARISON_SECONDS} value={before} />
            </label>
            <button type="button" className="button primary" disabled>
              I’ve tried this!
            </button>
            <p className={styles.note} role="status">
              Keep working in view. Your before measurement needs{" "}
              {COMPARISON_SECONDS - before} more seconds.
            </p>
          </>
        );
      case "measuring":
        return (
          <>
            <label className={styles.progress}>
              <span>Measuring after the change</span>
              <span>
                {after} / {COMPARISON_SECONDS}s
              </span>
              <progress max={COMPARISON_SECONDS} value={after} />
            </label>
            <button type="button" className="button primary" disabled aria-busy="true">
              Measuring…
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={sessionAction.onViewComparison}
            >
              View desk adjustment
            </button>
            <p className={styles.note} role="status">
              Keep working in view. Results appear when this window finishes.
            </p>
          </>
        );
      case "complete": {
        const result = sessionAction.result;
        return (
          <>
            {result && (
              <div className={styles.comparison}>
                <p className={styles.resultLabel}>Time spent leaning</p>
                <div className={styles.comparisonRow}>
                  <span>Before</span>
                  <progress max={100} value={result.before} aria-hidden="true" />
                  <strong>{result.before}%</strong>
                </div>
                <div className={styles.comparisonRow}>
                  <span>After</span>
                  <progress max={100} value={result.after} aria-hidden="true" />
                  <strong>{result.after}%</strong>
                </div>
              </div>
            )}
            <button type="button" className="button primary" onClick={sessionAction.onViewComparison}>
              View comparison result
            </button>
            <p className={styles.note}>
              The full before-and-after result is in the desk adjustment panel.
            </p>
          </>
        );
      }
      case "ready":
      default:
        return (
          <>
            <button type="button" className="button primary" onClick={sessionAction.onTried}>
              I’ve tried this!
            </button>
            <p className={styles.note}>
              Opens the desk adjustment check and measures the change afterwards.
            </p>
          </>
        );
    }
  }

  return (
    <section className={`panel ${styles.section}`} aria-labelledby={titleId}>
      <div className={styles.heading}>
        <h2 id={titleId}>Check your workspace</h2>
        <p>
          Add a photo of your desk and your pet will suggest one practical adjustment. The photo
          is compressed on your device before anything is sent.
        </p>
      </div>

      <div className={styles.grid}>
        <div className={styles.photoColumn}>
          {photo ? (
            <>
              <div className={styles.imageFrame}>
                {/* eslint-disable-next-line @next/next/no-img-element -- the preview is a local object URL of the exact compressed blob that is uploaded */}
                <img
                  src={photo.url}
                  alt={`Selected workspace photo: ${photo.name}`}
                  width={photo.width}
                  height={photo.height}
                  className={styles.previewImage}
                />
                {overlay && (
                  <span
                    className={styles.overlay}
                    style={overlay}
                    aria-hidden="true"
                    data-testid="analysis-overlay"
                  />
                )}
              </div>
              <div className={styles.photoMeta}>
                <span className={styles.photoInfo}>
                  {photo.name} · {photo.width}×{photo.height} · {formatBytes(photo.bytes)}
                </span>
                <div className={styles.photoActions}>
                  {filePicker("Replace photo", "secondary")}
                  <button type="button" className="button secondary" onClick={removePhoto}>
                    Remove
                  </button>
                </div>
              </div>
              {overlay && (
                <p className={styles.note}>
                  The green outline marks the area to adjust in this photograph.
                </p>
              )}
            </>
          ) : (
            <div className={styles.emptyState}>
              <p className={styles.emptyTitle}>No workspace photo selected</p>
              <p className={styles.emptyText}>
                Choose a JPEG, PNG or WebP photo taken from a little further back, with the laptop,
                desk and your chair in view.
              </p>
              {filePicker("Choose a photo", "primary")}
            </div>
          )}

          {isCompressing && !isAnalyzing && (
            <p className={styles.status} role="status">
              Preparing your photo on this device…
            </p>
          )}
          {compressionError && (
            <p className={styles.error} role="alert">
              {compressionError}
            </p>
          )}

          {analysis && (
            <div className={styles.result} aria-live="polite">
              {MOCK_ANALYSIS_ENABLED && (
                <p className={styles.mockBadge}>Simulated result · mock mode</p>
              )}

              <div className={styles.petRow}>
                <span className={styles.petAvatar}>
                  <Rabbit small />
                </span>
                <p className={styles.petMessage}>{analysis.petMessage}</p>
              </div>

              {analysis.status === "need_wider_photo" ? (
                <div className={styles.wider}>
                  <div className={styles.resultSection}>
                    <p className={styles.resultLabel}>Next step</p>
                    <h3>Let’s get a wider view</h3>
                  </div>
                  <p className={styles.suggestion}>{analysis.priorityIssue}</p>
                  <p className={styles.note}>{analysis.suggestion}</p>
                  <p className={styles.note}>
                    Include the laptop, the desk surface and the chair in the next photograph.
                  </p>
                  <div className={styles.actionBlock}>
                    {filePicker("Choose another photo", "primary")}
                  </div>
                </div>
              ) : (
                <div className={styles.recommendation}>
                  <div className={styles.resultSection}>
                    <p className={styles.resultLabel}>Priority issue</p>
                    <h3>{analysis.priorityIssue}</h3>
                  </div>
                  <div className={`${styles.resultSection} ${styles.adjustmentBlock}`}>
                    <p className={styles.resultLabel}>Recommended adjustment</p>
                    <p className={styles.suggestion}>{analysis.suggestion}</p>
                  </div>
                  <div className={styles.actionBlock}>{renderSessionAction()}</div>
                </div>
              )}

              {MOCK_ANALYSIS_ENABLED && <p className={styles.mockNote}>{MOCK_NOTICE}</p>}
            </div>
          )}
        </div>

        <div className={styles.settings}>
          <fieldset className={styles.constraints}>
            <legend>Workspace constraints</legend>
            <p className={styles.settingsHint}>Select anything that applies to your setup.</p>
            {CONSTRAINT_OPTIONS.map((constraint) => (
              <label key={constraint} className={styles.checkbox}>
                <input
                  type="checkbox"
                  checked={selectedConstraints.includes(constraint)}
                  onChange={() => toggleConstraint(constraint)}
                />
                <span>{constraint}</span>
              </label>
            ))}
            <label className={styles.customLabel} htmlFor={customId}>
              Add your own constraint
            </label>
            <input
              id={customId}
              type="text"
              className={styles.textInput}
              value={customConstraint}
              maxLength={MAX_CONSTRAINT_LENGTH}
              onChange={(event) => setCustomConstraint(event.target.value)}
              placeholder="Optional, e.g. shared desk"
            />
            <p className={styles.charCount}>{customLength} / {MAX_CONSTRAINT_LENGTH}</p>
          </fieldset>

          {accessCodeRequired && !MOCK_ANALYSIS_ENABLED && (
            <div className={styles.accessBox}>
              <label className={styles.accessLabel} htmlFor={accessCodeId}>
                Analysis access code
              </label>
              <input
                ref={accessCodeRef}
                id={accessCodeId}
                name="analysis-access-code"
                type="password"
                className={styles.textInput}
                value={accessCode}
                maxLength={128}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={isAnalyzing}
                onChange={(event) => setAccessCode(event.target.value)}
                aria-describedby={`${accessCodeId}-hint`}
              />
              <p id={`${accessCodeId}-hint`} className={styles.settingsHint}>
                Ask the event organiser for the shared code. It stays in this page only and is
                never saved.
              </p>
            </div>
          )}

          <div className={styles.consentBox}>
            <label className={styles.consentLabel} htmlFor={consentId}>
              <input
                id={consentId}
                type="checkbox"
                checked={consent}
                disabled={!photo || isCompressing}
                onChange={(event) => setConsent(event.target.checked)}
              />
              <span>
                I agree to send this photograph, my selected constraints and posture summary to
                Gemini for analysis.
              </span>
            </label>
            <ul className={styles.consentList}>
              <li>Only the selected workspace photograph and the text above are sent.</li>
              <li>Live webcam frames and raw posture landmarks stay on this device.</li>
              <li>Avoid including faces, personal documents or sensitive information in the photo.</li>
              <li>This app does not store uploaded photographs.</li>
            </ul>
          </div>

          {MOCK_ANALYSIS_ENABLED && (
            <div className={styles.mockControls}>
              <p className={styles.mockBadge}>Development-only mock mode</p>
              <label className={styles.mockLabel} htmlFor={`${customId}-scenario`}>
                Mock scenario
              </label>
              <select
                id={`${customId}-scenario`}
                className={styles.select}
                value={mockScenario}
                onChange={(event) => setMockScenario(event.target.value as MockScenario)}
              >
                {MOCK_SCENARIOS.map((scenario) => (
                  <option key={scenario.value} value={scenario.value}>
                    {scenario.label}
                  </option>
                ))}
              </select>
              <p className={styles.settingsHint}>
                No Gemini request is made while mock mode is enabled.
              </p>
            </div>
          )}

          <button
            type="button"
            className={`button primary ${styles.analyzeButton}`}
            onClick={handleAnalyze}
            disabled={!canAnalyze || retrySeconds > 0}
            aria-busy={isAnalyzing}
          >
            {retrySeconds > 0
              ? `Try again in ${retrySeconds}s`
              : isAnalyzing
                ? "Analysing photo…"
                : "Analyse photo"}
          </button>

          <p className={styles.status} role="status" aria-live="polite">
            {isAnalyzing
              ? "Analysing your workspace photo. This can take a few seconds."
              : photo && !consent
                ? "Confirm the consent checkbox to enable analysis."
                : accessCodeRequired && !MOCK_ANALYSIS_ENABLED && accessCode.trim().length === 0
                  ? "Enter the analysis access code to enable analysis."
                  : ""}
          </p>

          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}

          {retrySeconds > 0 && (
            <p className={styles.note}>
              You can analyse another photo in {retrySeconds} second
              {retrySeconds === 1 ? "" : "s"}. Your photo and choices are kept.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
