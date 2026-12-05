import type { EngineStatus } from "./types";

export type WakeRecoveryAction =
  | { type: "none" }
  | { type: "play" }
  | { type: "snap-and-play" }
  | { type: "restart-load-and-play" }
  | { type: "reload-stream"; reason: "visibility-recovery" };

export type PostWakeAction =
  | { type: "none" }
  | { type: "play" }
  | { type: "reload-stream"; reason: "visibility-recovery" };

export interface WakeEvaluationInput {
  userPaused: boolean;
  dvrActive: boolean;
  videoPaused: boolean;
  readyState: number;
  bufferSec: number;
  effectiveLatencySec: number | null;
  hardSeekThresholdSec: number;
  hiddenDurationMs: number;
  wasFrozen: boolean;
  hadErrorWhileHidden: boolean;
  status: EngineStatus;
}

export interface PostWakeCheckInput {
  userPaused: boolean;
  dvrActive: boolean;
  visible: boolean;
  isSwitching: boolean;
  videoPaused: boolean;
  readyState: number;
  bufferSec: number;
  status: EngineStatus;
  timeBeforeSec: number;
  timeAfterSec: number;
}

export interface PauseClassificationInput {
  visibilityState: DocumentVisibilityState;
  isFrozen: boolean;
  inPictureInPicture: boolean;
  internalTransition: boolean;
  hasStartedPlaying: boolean;
}

/** Duration after waking from hidden/frozen state during which throttled-timer
 *  watchdog/timeout bursts should not penalize edge node health. */
export const WAKE_DEGRADATION_GRACE_MS = 3000;

/**
 * Determines whether a `<video>` `pause` event was initiated by the user
 * versus automatically triggered by Chrome backgrounding / Tab Freeze / autoplay deferral.
 */
export function isUserInitiatedPause(input: PauseClassificationInput): boolean {
  if (input.internalTransition) {
    return false;
  }
  if (!input.hasStartedPlaying) {
    return false;
  }
  if (input.isFrozen) {
    return false;
  }
  if (input.visibilityState !== "visible" && !input.inPictureInPicture) {
    return false;
  }
  return true;
}

/**
 * Returns true while the tab is hidden/frozen or within the brief grace window
 * right after waking up (when throttled `setTimeout` watchdogs fire in a burst).
 */
export function shouldSuppressDegradation(params: {
  isHidden: boolean;
  isFrozen: boolean;
  nowMs: number;
  lastWakeAtMs: number;
  graceMs?: number;
}): boolean {
  if (params.isHidden || params.isFrozen) {
    return true;
  }
  const grace = params.graceMs ?? WAKE_DEGRADATION_GRACE_MS;
  return params.lastWakeAtMs > 0 && params.nowMs - params.lastWakeAtMs < grace;
}

/**
 * Decides the immediate recovery action when a Twitch tab transitions from
 * hidden/frozen back to visible/active.
 *
 * Strictly non-intrusive: NEVER seeks, interrupts, or reloads a stream that
 * is already playing (`!videoPaused && status === "playing"`).
 */
export function evaluateWakeRecovery(input: WakeEvaluationInput): WakeRecoveryAction {
  if (input.userPaused) {
    return { type: "none" };
  }

  if (input.hadErrorWhileHidden || input.status === "error") {
    return { type: "reload-stream", reason: "visibility-recovery" };
  }

  if (input.dvrActive) {
    return input.videoPaused ? { type: "play" } : { type: "none" };
  }

  // If the stream is actively playing, never interrupt it (no seeks, no reloads),
  // even after returning from a long background tab or a window drag visibility flicker.
  if (!input.videoPaused && input.status === "playing") {
    return { type: "none" };
  }

  // Browser paused the video (e.g., Tab Freeze / sleep or background-tab autoplay deferral).
  if (input.videoPaused) {
    if (input.wasFrozen && input.readyState < 2 && input.bufferSec < 0.1) {
      return { type: "restart-load-and-play" };
    }
    const driftedFar =
      input.effectiveLatencySec !== null &&
      Number.isFinite(input.effectiveLatencySec) &&
      input.effectiveLatencySec > input.hardSeekThresholdSec;
    if (input.wasFrozen || driftedFar || input.readyState < 2) {
      return { type: "snap-and-play" };
    }
    return { type: "play" };
  }

  // Background-opened tab still stuck in initial loading with zero data.
  if (input.status === "loading" && input.readyState === 0) {
    return { type: "play" };
  }

  return { type: "none" };
}

/**
 * Conservative fallback check run ~5s ONLY after waking a browser-paused/frozen video.
 * Never touches a stream whose playhead is advancing or that already has buffered data.
 */
export function evaluatePostWakeCheck(input: PostWakeCheckInput): PostWakeAction {
  if (input.userPaused || input.dvrActive || !input.visible || input.isSwitching) {
    return { type: "none" };
  }

  if (input.status === "error") {
    return { type: "reload-stream", reason: "visibility-recovery" };
  }

  if (input.videoPaused) {
    return { type: "play" };
  }

  const timeDelta = input.timeAfterSec - input.timeBeforeSec;
  const completelyStuck =
    (!Number.isFinite(timeDelta) || timeDelta < 0.05) &&
    input.readyState < 2 &&
    input.bufferSec < 0.05;

  if (completelyStuck) {
    return { type: "reload-stream", reason: "visibility-recovery" };
  }

  return { type: "none" };
}
