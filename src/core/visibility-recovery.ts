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

  // If the stream is actively playing with decoded media present, never interrupt it
  // (no seeks, no reloads), even after returning from a long background tab or window drag.
  // If readyState === 0 && bufferSec === 0, the media element was unexpectedly emptied,
  // so allow recovery instead of leaving a solid black screen with a green "playing" badge.
  if (!input.videoPaused && input.status === "playing" && (input.readyState > 0 || input.bufferSec > 0)) {
    return { type: "none" };
  }

  if (!input.videoPaused && input.status === "playing" && input.readyState === 0 && input.bufferSec <= 0) {
    return { type: "restart-load-and-play" };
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

export type HiddenFatalErrorAction =
  | { type: "defer-until-visible" }
  | { type: "recover-media" }
  | { type: "background-reload" };

export interface HiddenFatalErrorInput {
  isFrozen: boolean;
  userPaused: boolean;
  hasEverPlayed: boolean;
  errorType: "network" | "media" | "other";
  canRecoverMedia: boolean;
}

/**
 * Decides how to handle a fatal hls.js error while the tab is hidden or occluded
 * (another tab active or another window covering Chrome).
 *
 * When the stream has already been playing and the tab is NOT frozen/user-paused,
 * recovers immediately in the background so audio keeps playing without waiting
 * for the user to switch back to the tab.
 */
export function evaluateHiddenFatalError(
  input: HiddenFatalErrorInput
): HiddenFatalErrorAction {
  if (input.isFrozen || input.userPaused || !input.hasEverPlayed) {
    return { type: "defer-until-visible" };
  }
  if (input.errorType === "media" && input.canRecoverMedia) {
    return { type: "recover-media" };
  }
  return { type: "background-reload" };
}

export type BackgroundWatchdogAction =
  | { type: "none" }
  | { type: "reset-rate" }
  | { type: "resume-play" }
  | { type: "nudge-buffer"; targetTime: number }
  | { type: "restart-load" }
  | { type: "reload-stream" };

export interface BackgroundWatchdogInput {
  isHidden: boolean;
  isFrozen: boolean;
  userPaused: boolean;
  dvrActive: boolean;
  isSwitching: boolean;
  hasEverPlayed: boolean;
  videoPaused: boolean;
  videoMuted: boolean;
  videoVolume: number;
  playbackRate: number;
  readyState: number;
  currentTime: number;
  /** Current forward buffer ahead of playhead in seconds (optional for backwards compat) */
  bufferSec?: number;
  /** Milliseconds since the last MSE SourceBuffer append started or finished */
  msSinceLastAppend?: number;
  stuckDurationMs: number;
  nextBufferedRangeStart: number | null;
  alreadyTriedSoftRecover: boolean;
  canAttemptResume: boolean;
}

/**
 * Keeps live playback healthy while the tab is hidden or occluded:
 * 1. Resets any elevated catch-up playbackRate back to 1.0x so forward buffer never drains to 0.
 * 2. Auto-resumes an unexpectedly paused audible video (without fighting Chrome pausing muted video).
 * 3. Detects genuine MSE stalls/buffer holes and nudges, restarts load (non-destructively), or
 *    reloads only after a prolonged dead stall — NEVER interrupting a stream that has buffered data
 *    or just appended a fresh segment!
 */
export function evaluateBackgroundWatchdog(
  input: BackgroundWatchdogInput
): BackgroundWatchdogAction {
  if (
    input.isFrozen ||
    input.userPaused ||
    input.dvrActive ||
    input.isSwitching ||
    !input.hasEverPlayed
  ) {
    return { type: "none" };
  }

  if (input.isHidden && Math.abs(input.playbackRate - 1.0) > 0.005) {
    return { type: "reset-rate" };
  }

  const isAudible = !input.videoMuted && input.videoVolume > 0;

  if (input.isHidden && input.videoPaused && isAudible && input.canAttemptResume) {
    return { type: "resume-play" };
  }

  if (!input.videoPaused && (isAudible || !input.isHidden)) {
    const bufferSec =
      typeof input.bufferSec === "number" && Number.isFinite(input.bufferSec)
        ? Math.max(0, input.bufferSec)
        : 0;
    const msSinceLastAppend =
      typeof input.msSinceLastAppend === "number" && Number.isFinite(input.msSinceLastAppend)
        ? Math.max(0, input.msSinceLastAppend)
        : Number.POSITIVE_INFINITY;

    const isStuck =
      (input.readyState < 3 && input.stuckDurationMs >= 7000) ||
      input.stuckDurationMs >= 9000;

    if (isStuck) {
      // Non-destructive gap nudge is always safe when a future buffered range already exists
      if (
        !input.alreadyTriedSoftRecover &&
        input.nextBufferedRangeStart !== null &&
        Number.isFinite(input.nextBufferedRangeStart) &&
        input.nextBufferedRangeStart > input.currentTime &&
        input.nextBufferedRangeStart - input.currentTime <= 4.0
      ) {
        return {
          type: "nudge-buffer",
          targetTime: Math.round((input.nextBufferedRangeStart + 0.05) * 100) / 100,
        };
      }

      // If forward buffer already holds playable data OR a segment just started/finished
      // appending, NEVER call restart-load or reload-stream — let MSE finish decoding it!
      if (bufferSec >= 0.35 || msSinceLastAppend < 3000) {
        return { type: "none" };
      }

      if (!input.alreadyTriedSoftRecover) {
        return { type: "restart-load" };
      }

      // Only escalate to a full stream reload after a prolonged genuinely dead stall
      // with empty buffer and no recent segment appends (protects against Chrome's 5s bursts).
      if (input.stuckDurationMs >= 20_000 && bufferSec < 0.2 && msSinceLastAppend >= 4000) {
        return { type: "reload-stream" };
      }
    }
  }

  return { type: "none" };
}

export interface SafeLiveSeekInput {
  currentTime: number;
  targetTime: number;
  bufferedEndAtTarget: number | null;
  bufferedEndAtCurrent: number | null;
  effectiveLatencySec: number;
  inWakeGrace: boolean;
}

/**
 * Ensures live-edge catch-up seeks do not cause visible rebuffering spinners
 * right when returning to a tab or when the seek target is not yet buffered.
 */
export function resolveSafeLiveSeekTarget(input: SafeLiveSeekInput): number | null {
  if (input.inWakeGrace) {
    return null;
  }

  if (
    input.bufferedEndAtTarget !== null &&
    Number.isFinite(input.bufferedEndAtTarget) &&
    input.bufferedEndAtTarget - input.targetTime >= 0.6
  ) {
    return input.targetTime;
  }

  if (input.effectiveLatencySec >= 18.0) {
    return input.targetTime;
  }

  if (
    input.bufferedEndAtCurrent !== null &&
    Number.isFinite(input.bufferedEndAtCurrent) &&
    input.bufferedEndAtCurrent > input.currentTime + 3.2
  ) {
    // Never slash forward buffer below 2.5s when seeking inside current buffer!
    const clamped =
      Math.round(Math.min(input.targetTime, input.bufferedEndAtCurrent - 2.5) * 100) / 100;
    if (clamped > input.currentTime + 0.6) {
      return clamped;
    }
  }

  return null;
}

const RECOVERY_RETRY_DELAYS_MS = [2500, 4000, 7000, 11_000, 15_000] as const;

export function computeRecoveryRetryDelayMs(attempt: number): number {
  const idx = Math.max(0, Math.min(RECOVERY_RETRY_DELAYS_MS.length - 1, Math.floor(attempt)));
  return RECOVERY_RETRY_DELAYS_MS[idx];
}
