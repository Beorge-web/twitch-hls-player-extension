import { describe, it, expect } from "vitest";
import {
  computeRecoveryRetryDelayMs,
  evaluateBackgroundWatchdog,
  evaluateHiddenFatalError,
  evaluatePostWakeCheck,
  evaluateWakeRecovery,
  isUserInitiatedPause,
  resolveSafeLiveSeekTarget,
  shouldSuppressDegradation,
} from "../src/core/visibility-recovery";

describe("isUserInitiatedPause", () => {
  it("classifies pauses while hidden or frozen as browser-initiated, not user pause", () => {
    expect(
      isUserInitiatedPause({
        visibilityState: "hidden",
        isFrozen: false,
        inPictureInPicture: false,
        internalTransition: false,
        hasStartedPlaying: true,
      })
    ).toBe(false);

    expect(
      isUserInitiatedPause({
        visibilityState: "visible",
        isFrozen: true,
        inPictureInPicture: false,
        internalTransition: false,
        hasStartedPlaying: true,
      })
    ).toBe(false);
  });

  it("classifies pauses while visible or in PiP as user-initiated", () => {
    expect(
      isUserInitiatedPause({
        visibilityState: "visible",
        isFrozen: false,
        inPictureInPicture: false,
        internalTransition: false,
        hasStartedPlaying: true,
      })
    ).toBe(true);

    expect(
      isUserInitiatedPause({
        visibilityState: "hidden",
        isFrozen: false,
        inPictureInPicture: true,
        internalTransition: false,
        hasStartedPlaying: true,
      })
    ).toBe(true);
  });

  it("never marks pause as user-initiated before playback ever started or during internal switch", () => {
    expect(
      isUserInitiatedPause({
        visibilityState: "visible",
        isFrozen: false,
        inPictureInPicture: false,
        internalTransition: false,
        hasStartedPlaying: false,
      })
    ).toBe(false);

    expect(
      isUserInitiatedPause({
        visibilityState: "visible",
        isFrozen: false,
        inPictureInPicture: false,
        internalTransition: true,
        hasStartedPlaying: true,
      })
    ).toBe(false);
  });
});

describe("shouldSuppressDegradation", () => {
  it("suppresses degradation while hidden, frozen, or within wake grace window", () => {
    expect(
      shouldSuppressDegradation({
        isHidden: true,
        isFrozen: false,
        nowMs: 10_000,
        lastWakeAtMs: 0,
      })
    ).toBe(true);

    expect(
      shouldSuppressDegradation({
        isHidden: false,
        isFrozen: false,
        nowMs: 12_000,
        lastWakeAtMs: 10_000,
      })
    ).toBe(true);

    expect(
      shouldSuppressDegradation({
        isHidden: false,
        isFrozen: false,
        nowMs: 14_000,
        lastWakeAtMs: 10_000,
      })
    ).toBe(false);
  });
});

describe("evaluateWakeRecovery", () => {
  const base = {
    userPaused: false,
    dvrActive: false,
    videoPaused: false,
    readyState: 4,
    bufferSec: 3.5,
    effectiveLatencySec: 3.2,
    hardSeekThresholdSec: 7.0,
    hiddenDurationMs: 10_000,
    wasFrozen: false,
    hadErrorWhileHidden: false,
    status: "playing" as const,
  };

  it("never interrupts or reloads an actively playing stream on tab return or window drag", () => {
    // Brief tab switch or window drag
    expect(evaluateWakeRecovery(base)).toEqual({ type: "none" });

    // Even after a long 2-minute background tab, if still playing with media, do NOT seek or reload!
    expect(
      evaluateWakeRecovery({
        ...base,
        hiddenDurationMs: 120_000,
        bufferSec: 0.15,
        readyState: 2,
        effectiveLatencySec: 8.5,
      })
    ).toEqual({ type: "none" });
  });

  it("recovers if video was unexpectedly emptied (readyState 0, buffer 0) despite playing status", () => {
    expect(
      evaluateWakeRecovery({
        ...base,
        videoPaused: false,
        readyState: 0,
        bufferSec: 0,
        status: "playing",
      })
    ).toEqual({ type: "restart-load-and-play" });
  });

  it("never resumes when user explicitly paused before hiding tab", () => {
    expect(
      evaluateWakeRecovery({
        ...base,
        userPaused: true,
        videoPaused: true,
        wasFrozen: true,
        readyState: 1,
        bufferSec: 0,
      })
    ).toEqual({ type: "none" });
  });

  it("restarts load and plays after tab freeze when Chrome paused video and buffer is empty", () => {
    expect(
      evaluateWakeRecovery({
        ...base,
        videoPaused: true,
        wasFrozen: true,
        readyState: 1,
        bufferSec: 0,
        hiddenDurationMs: 35_000,
      })
    ).toEqual({ type: "restart-load-and-play" });
  });

  it("snaps to live and plays after tab freeze when Chrome paused video with buffer present", () => {
    expect(
      evaluateWakeRecovery({
        ...base,
        videoPaused: true,
        wasFrozen: true,
        readyState: 4,
        bufferSec: 5.9,
        hiddenDurationMs: 25_000,
      })
    ).toEqual({ type: "snap-and-play" });
  });

  it("simply calls play when browser paused video briefly without freeze or large drift", () => {
    expect(
      evaluateWakeRecovery({
        ...base,
        videoPaused: true,
        wasFrozen: false,
        readyState: 4,
        bufferSec: 3.0,
        effectiveLatencySec: 3.5,
      })
    ).toEqual({ type: "play" });
  });

  it("reloads stream cleanly ONLY if a fatal error occurred while tab was hidden", () => {
    expect(
      evaluateWakeRecovery({
        ...base,
        hadErrorWhileHidden: true,
      })
    ).toEqual({ type: "reload-stream", reason: "visibility-recovery" });
  });

  it("starts playback when opened in a background tab and stuck in loading", () => {
    expect(
      evaluateWakeRecovery({
        ...base,
        videoPaused: true,
        readyState: 0,
        bufferSec: 0,
        status: "loading",
      })
    ).toEqual({ type: "snap-and-play" });
  });
});

describe("evaluatePostWakeCheck", () => {
  const base = {
    userPaused: false,
    dvrActive: false,
    visible: true,
    isSwitching: false,
    videoPaused: false,
    readyState: 4,
    bufferSec: 3.2,
    status: "playing" as const,
    timeBeforeSec: 50,
    timeAfterSec: 55.0,
  };

  it("does nothing when playback is advancing or buffer is healthy", () => {
    expect(evaluatePostWakeCheck(base)).toEqual({ type: "none" });

    // Even if readyState momentarily dipped to 2 while buffering, do NOT reload!
    expect(
      evaluatePostWakeCheck({
        ...base,
        readyState: 2,
        bufferSec: 0.2,
        timeAfterSec: 50.0,
      })
    ).toEqual({ type: "none" });
  });

  it("only reloads when completely dead (no time progress, readyState < 2, empty buffer)", () => {
    expect(
      evaluatePostWakeCheck({
        ...base,
        readyState: 1,
        bufferSec: 0,
        timeAfterSec: 50.0,
      })
    ).toEqual({ type: "reload-stream", reason: "visibility-recovery" });
  });

  it("calls play without reloading if video is still browser-paused", () => {
    expect(
      evaluatePostWakeCheck({
        ...base,
        videoPaused: true,
      })
    ).toEqual({ type: "play" });
  });
});

describe("evaluateHiddenFatalError", () => {
  it("recovers actively playing background stream on fatal network error instead of abandoning audio", () => {
    expect(
      evaluateHiddenFatalError({
        isFrozen: false,
        userPaused: false,
        hasEverPlayed: true,
        errorType: "network",
        canRecoverMedia: true,
      })
    ).toEqual({ type: "background-reload" });
  });

  it("attempts in-place recoverMediaError first on hidden media error, then falls back to reload", () => {
    expect(
      evaluateHiddenFatalError({
        isFrozen: false,
        userPaused: false,
        hasEverPlayed: true,
        errorType: "media",
        canRecoverMedia: true,
      })
    ).toEqual({ type: "recover-media" });

    expect(
      evaluateHiddenFatalError({
        isFrozen: false,
        userPaused: false,
        hasEverPlayed: true,
        errorType: "media",
        canRecoverMedia: false,
      })
    ).toEqual({ type: "background-reload" });
  });

  it("defers recovery when tab is genuinely frozen, user-paused, or never started playing yet", () => {
    expect(
      evaluateHiddenFatalError({
        isFrozen: true,
        userPaused: false,
        hasEverPlayed: true,
        errorType: "network",
        canRecoverMedia: true,
      })
    ).toEqual({ type: "defer-until-visible" });

    expect(
      evaluateHiddenFatalError({
        isFrozen: false,
        userPaused: true,
        hasEverPlayed: true,
        errorType: "network",
        canRecoverMedia: true,
      })
    ).toEqual({ type: "defer-until-visible" });

    expect(
      evaluateHiddenFatalError({
        isFrozen: false,
        userPaused: false,
        hasEverPlayed: false,
        errorType: "network",
        canRecoverMedia: true,
      })
    ).toEqual({ type: "defer-until-visible" });
  });
});

describe("evaluateBackgroundWatchdog", () => {
  const base = {
    isHidden: true,
    isFrozen: false,
    userPaused: false,
    dvrActive: false,
    isSwitching: false,
    hasEverPlayed: true,
    videoPaused: false,
    videoMuted: false,
    videoVolume: 0.5,
    playbackRate: 1.0,
    readyState: 4,
    currentTime: 50.0,
    stuckDurationMs: 0,
    nextBufferedRangeStart: null as number | null,
    alreadyTriedSoftRecover: false,
    canAttemptResume: true,
  };

  it("immediately resets elevated catch-up playbackRate (e.g. 1.06x) back to 1.0x when hidden", () => {
    expect(
      evaluateBackgroundWatchdog({
        ...base,
        playbackRate: 1.06,
      })
    ).toEqual({ type: "reset-rate" });
  });

  it("resumes unexpectedly paused audible video in a hidden tab, but does not fight Chrome pausing muted hidden video", () => {
    expect(
      evaluateBackgroundWatchdog({
        ...base,
        videoPaused: true,
        videoMuted: false,
        videoVolume: 0.4,
      })
    ).toEqual({ type: "resume-play" });

    expect(
      evaluateBackgroundWatchdog({
        ...base,
        videoPaused: true,
        videoMuted: true,
      })
    ).toEqual({ type: "none" });
  });

  it("nudges past a small MSE buffer hole or restarts load when audible background playback stalls", () => {
    expect(
      evaluateBackgroundWatchdog({
        ...base,
        readyState: 2,
        stuckDurationMs: 7500,
        nextBufferedRangeStart: 51.2,
      })
    ).toEqual({ type: "nudge-buffer", targetTime: 51.25 });

    expect(
      evaluateBackgroundWatchdog({
        ...base,
        readyState: 2,
        stuckDurationMs: 7500,
        nextBufferedRangeStart: null,
      })
    ).toEqual({ type: "restart-load" });
  });

  it("escalates to background stream reload only after prolonged dead stall with empty buffer", () => {
    // 14.5s is still within transient Chrome 5s background burst tolerance -> wait
    expect(
      evaluateBackgroundWatchdog({
        ...base,
        readyState: 2,
        bufferSec: 0,
        msSinceLastAppend: 5000,
        stuckDurationMs: 14_500,
        alreadyTriedSoftRecover: true,
      })
    ).toEqual({ type: "none" });

    // 20.5s dead stall with empty buffer and no recent appends -> reload
    expect(
      evaluateBackgroundWatchdog({
        ...base,
        readyState: 2,
        bufferSec: 0,
        msSinceLastAppend: 6000,
        stuckDurationMs: 20_500,
        alreadyTriedSoftRecover: true,
      })
    ).toEqual({ type: "reload-stream" });
  });

  it("DIAG2 regression: NEVER restarts load or reloads when a segment just appended or buffer is present", () => {
    // Exact DIAG2 ms=17795 -> 17810 scenario: segment just appended 15ms ago while readyState=2
    expect(
      evaluateBackgroundWatchdog({
        ...base,
        readyState: 2,
        bufferSec: 0,
        msSinceLastAppend: 15,
        stuckDurationMs: 7500,
        alreadyTriedSoftRecover: false,
      })
    ).toEqual({ type: "none" });

    // Playable forward buffer already present -> never wipe MediaSource!
    expect(
      evaluateBackgroundWatchdog({
        ...base,
        readyState: 2,
        bufferSec: 1.8,
        msSinceLastAppend: 10_000,
        stuckDurationMs: 25_000,
        alreadyTriedSoftRecover: true,
      })
    ).toEqual({ type: "none" });
  });

  it("does nothing when user paused, frozen, or in DVR mode", () => {
    expect(
      evaluateBackgroundWatchdog({
        ...base,
        userPaused: true,
        videoPaused: true,
        playbackRate: 1.06,
      })
    ).toEqual({ type: "none" });

    expect(
      evaluateBackgroundWatchdog({
        ...base,
        isFrozen: true,
        stuckDurationMs: 20_000,
      })
    ).toEqual({ type: "none" });
  });
});

describe("resolveSafeLiveSeekTarget", () => {
  it("suppresses abrupt hard-seek during post-wake grace window so tab return never rebuffers", () => {
    expect(
      resolveSafeLiveSeekTarget({
        currentTime: 50,
        targetTime: 56,
        bufferedEndAtTarget: 57.5,
        bufferedEndAtCurrent: 57.5,
        effectiveLatencySec: 8.5,
        inWakeGrace: true,
      })
    ).toBeNull();
  });

  it("allows instant seek when target is safely inside an existing buffered range", () => {
    expect(
      resolveSafeLiveSeekTarget({
        currentTime: 50,
        targetTime: 55,
        bufferedEndAtTarget: 57.0,
        bufferedEndAtCurrent: 57.0,
        effectiveLatencySec: 8.5,
        inWakeGrace: false,
      })
    ).toBe(55);
  });

  it("clamps seek inside current buffer or skips unbuffered seek to prevent spinner on moderate drift", () => {
    expect(
      resolveSafeLiveSeekTarget({
        currentTime: 50,
        targetTime: 58,
        bufferedEndAtTarget: null,
        bufferedEndAtCurrent: 54.0,
        effectiveLatencySec: 9.0,
        inWakeGrace: false,
      })
    ).toBe(53.2);

    expect(
      resolveSafeLiveSeekTarget({
        currentTime: 50,
        targetTime: 58,
        bufferedEndAtTarget: null,
        bufferedEndAtCurrent: 51.0,
        effectiveLatencySec: 9.0,
        inWakeGrace: false,
      })
    ).toBeNull();
  });

  it("still permits unbuffered live jump when lag is extreme (>= 18s)", () => {
    expect(
      resolveSafeLiveSeekTarget({
        currentTime: 50,
        targetTime: 72,
        bufferedEndAtTarget: null,
        bufferedEndAtCurrent: 52.0,
        effectiveLatencySec: 22.0,
        inWakeGrace: false,
      })
    ).toBe(72);
  });
});

describe("computeRecoveryRetryDelayMs", () => {
  it("backs off progressively and caps at 15s", () => {
    expect(computeRecoveryRetryDelayMs(0)).toBe(2500);
    expect(computeRecoveryRetryDelayMs(1)).toBe(4000);
    expect(computeRecoveryRetryDelayMs(2)).toBe(7000);
    expect(computeRecoveryRetryDelayMs(10)).toBe(15_000);
  });
});
