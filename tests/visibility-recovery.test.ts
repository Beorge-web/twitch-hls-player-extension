import { describe, it, expect } from "vitest";
import {
  evaluatePostWakeCheck,
  evaluateWakeRecovery,
  isUserInitiatedPause,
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

  it("restarts load and plays after tab freeze when buffer is empty (black screen repro)", () => {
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

  it("snaps to live and plays after tab freeze when buffer is present but Chrome paused video", () => {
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

  it("reloads stream cleanly if a fatal error occurred while tab was hidden", () => {
    expect(
      evaluateWakeRecovery({
        ...base,
        hadErrorWhileHidden: true,
      })
    ).toEqual({ type: "reload-stream", reason: "visibility-recovery" });
  });

  it("snaps and plays when opened in a background tab and stuck in loading", () => {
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

  it("still schedules verify-playback when a short tab switch appears healthy", () => {
    expect(evaluateWakeRecovery(base)).toEqual({ type: "verify-playback" });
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
    timeAfterSec: 52.5,
    framesBefore: 100,
    framesAfter: 250,
    alreadyAttemptedSoftRecovery: false,
  };

  it("does nothing when playback and decoded video frames are advancing smoothly", () => {
    expect(evaluatePostWakeCheck(base)).toEqual({ type: "none" });
  });

  it("recovers media when time advances or stalls with 0 new decoded frames (frozen/black screen)", () => {
    expect(
      evaluatePostWakeCheck({
        ...base,
        framesBefore: 100,
        framesAfter: 100,
      })
    ).toEqual({ type: "recover-media" });
  });

  it("escalates to full reload when soft recovery was already attempted or buffer is empty", () => {
    expect(
      evaluatePostWakeCheck({
        ...base,
        timeAfterSec: 50,
        bufferSec: 0,
      })
    ).toEqual({ type: "reload-stream", reason: "visibility-recovery" });

    expect(
      evaluatePostWakeCheck({
        ...base,
        videoPaused: true,
        alreadyAttemptedSoftRecovery: true,
      })
    ).toEqual({ type: "reload-stream", reason: "visibility-recovery" });
  });
});
