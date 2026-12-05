import type { EngineStatus } from "./types";

export type WakeRecoveryAction =
  | { type: "none" }
  | { type: "play" }
  | { type: "snap-and-play" }
  | { type: "restart-load-and-play" }
  | { type: "reload-stream"; reason: "visibility-recovery" }
  | { type: "verify-playback" };

export type PostWakeAction =
  | { type: "none" }
  | { type: "snap-and-play" }
  | { type: "recover-media" }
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
  framesBefore: number | null;
  framesAfter: number | null;
  alreadyAttemptedSoftRecovery: boolean;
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

/** Hidden duration threshold above which live playlist/MSE state is treated as potentially stale. */
export const LONG_HIDDEN_THRESHOLD_MS = 45_000;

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

  const isStaleSleep =
    input.wasFrozen || input.hiddenDurationMs >= LONG_HIDDEN_THRESHOLD_MS;
  const bufferEmpty = input.readyState < 3 || input.bufferSec < 0.25;

  if (isStaleSleep) {
    if (bufferEmpty) {
      return { type: "restart-load-and-play" };
    }
    return { type: "snap-and-play" };
  }

  const driftedFar =
    input.effectiveLatencySec !== null &&
    Number.isFinite(input.effectiveLatencySec) &&
    input.effectiveLatencySec > input.hardSeekThresholdSec;

  if (input.videoPaused || bufferEmpty || driftedFar || input.status === "loading") {
    return { type: "snap-and-play" };
  }

  return { type: "verify-playback" };
}

/**
 * Evaluates playback ~2.5s after waking to catch silent frozen frames,
 * black screens (0 decoded frames), or stalled MSE buffers that didn't throw a fatal error.
 */
export function evaluatePostWakeCheck(input: PostWakeCheckInput): PostWakeAction {
  if (input.userPaused || input.dvrActive || !input.visible || input.isSwitching) {
    return { type: "none" };
  }

  if (input.status === "error") {
    return { type: "reload-stream", reason: "visibility-recovery" };
  }

  const timeDelta = input.timeAfterSec - input.timeBeforeSec;
  const timeFrozen = !Number.isFinite(timeDelta) || timeDelta < 0.35;
  const framesFrozen =
    input.framesBefore !== null &&
    input.framesAfter !== null &&
    input.framesBefore >= 0 &&
    input.framesAfter >= 0 &&
    input.framesAfter <= input.framesBefore;

  if (input.videoPaused) {
    return input.alreadyAttemptedSoftRecovery
      ? { type: "reload-stream", reason: "visibility-recovery" }
      : { type: "snap-and-play" };
  }

  if (input.readyState < 3 || timeFrozen || framesFrozen) {
    if (input.alreadyAttemptedSoftRecovery || input.bufferSec < 0.1) {
      return { type: "reload-stream", reason: "visibility-recovery" };
    }
    return { type: "recover-media" };
  }

  return { type: "none" };
}
