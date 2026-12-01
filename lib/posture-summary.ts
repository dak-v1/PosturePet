import { COMPARISON_SECONDS, type Comparison } from "./lean-comparison";

type SessionState =
  | "idle"
  | "starting"
  | "calibrate"
  | "calibrating"
  | "steady"
  | "leaning"
  | "out-of-frame"
  | "paused"
  | "error";

const MAX_SUMMARY_LENGTH = 1000;

/**
 * Builds a short summary of the on-device posture session for the workspace
 * analysis prompt. Only values already measured by the session are included;
 * nothing is estimated or invented.
 */
export function summarizePosture({
  active,
  state,
  score,
  demoMode,
  comparison,
}: {
  active: boolean;
  state: SessionState;
  score: number | null;
  demoMode: boolean;
  comparison: Comparison;
}): string {
  if (!active) return "";

  const parts = [
    `On-device posture tracking is running${demoMode ? " in demo mode" : ""}.`,
  ];

  if (score !== null) {
    parts.push(
      `The user’s current lean score is ${score}% of their calibrated baseline${
        state === "leaning" ? ", and leaning forward has been flagged" : ""
      }.`,
    );
  } else if (state === "calibrating" || state === "calibrate") {
    parts.push("The user has not finished calibrating, so no lean score is available yet.");
  } else {
    parts.push("No live lean score is available right now.");
  }

  if (state === "out-of-frame") {
    parts.push("Their face and shoulders are currently out of frame.");
  } else if (state === "paused") {
    parts.push("Tracking is paused because the app is in the background.");
  } else if (state === "error") {
    parts.push("Tracking stopped because the camera session was interrupted.");
  }

  if (comparison.result) {
    parts.push(
      `A desk adjustment comparison over ${COMPARISON_SECONDS}-second windows measured leaning ${
        comparison.result.before
      }% before and ${comparison.result.after}% after the change.`,
    );
  }

  return parts.join(" ").slice(0, MAX_SUMMARY_LENGTH);
}
