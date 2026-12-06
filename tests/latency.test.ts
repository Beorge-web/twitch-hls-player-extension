import { describe, it, expect } from "vitest";
import {
  computeLatencyConfig,
  evaluateLatencyGuard,
  resolveControllableLatencySec,
} from "../src/core/latency";

describe("computeLatencyConfig", () => {
  it("clamps target latency into 2.0-5.0s and maintains safe segment cushion", () => {
    const low = computeLatencyConfig(1.0);
    expect(low.targetLatencySec).toBe(2.0);
    expect(low.liveSyncDuration).toBeGreaterThanOrEqual(2.0);

    const def = computeLatencyConfig(3.5);
    expect(def.targetLatencySec).toBe(3.5);
    expect(def.liveSyncDuration).toBe(3.0);
    expect(def.maxLiveSyncPlaybackRate).toBe(1.06);
    expect(def.minBufferForSpeedupSec).toBeGreaterThanOrEqual(2.0);

    const high = computeLatencyConfig(12.0);
    expect(high.targetLatencySec).toBe(5.0);
    expect(high.liveSyncDuration).toBe(4.5);
    expect(high.liveMaxLatencyDuration).toBeLessThanOrEqual(10.5);
  });
});

describe("evaluateLatencyGuard", () => {
  const config = computeLatencyConfig(3.5);

  it("keeps 1.0x speed inside the target 2-5s window", () => {
    const action = evaluateLatencyGuard({
      effectiveLatencySec: 3.3,
      bufferSec: 3.5,
      currentTime: 100,
      liveSyncPosition: 100.1,
      paused: false,
      currentPlaybackRate: 1.0,
      config,
    });
    expect(action).toEqual({ type: "none" });
  });

  it("applies smooth catch-up rate when drifting past target window with healthy buffer", () => {
    const mild = evaluateLatencyGuard({
      effectiveLatencySec: 4.3,
      bufferSec: 3.8,
      currentTime: 100,
      liveSyncPosition: 101.1,
      paused: false,
      currentPlaybackRate: 1.0,
      config,
    });
    expect(mild).toEqual({ type: "set-rate", rate: 1.03 });

    const moderate = evaluateLatencyGuard({
      effectiveLatencySec: 5.2,
      bufferSec: 4.1,
      currentTime: 100,
      liveSyncPosition: 102.2,
      paused: false,
      currentPlaybackRate: 1.03,
      config,
    });
    expect(moderate).toEqual({ type: "set-rate", rate: 1.06 });
  });

  it("never speeds up when buffer is below safety floor (protects against starvation)", () => {
    const action = evaluateLatencyGuard({
      effectiveLatencySec: 4.6,
      bufferSec: 1.6,
      currentTime: 100,
      liveSyncPosition: 101.0,
      paused: false,
      currentPlaybackRate: 1.06,
      config,
    });
    expect(action).toEqual({ type: "set-rate", rate: 1.0 });
  });

  it("restores 1.0x speed once latency returns to target", () => {
    const action = evaluateLatencyGuard({
      effectiveLatencySec: 3.4,
      bufferSec: 3.5,
      currentTime: 100,
      liveSyncPosition: 100,
      paused: false,
      currentPlaybackRate: 1.06,
      config,
    });
    expect(action).toEqual({ type: "set-rate", rate: 1.0 });
  });

  it("snaps directly to liveSyncPosition instead of accumulating 25s lag", () => {
    const action = evaluateLatencyGuard({
      effectiveLatencySec: 12.4,
      bufferSec: 8.0,
      currentTime: 100,
      liveSyncPosition: 109.4,
      paused: false,
      currentPlaybackRate: 1.0,
      config,
    });
    expect(action).toEqual({ type: "seek-live", targetTime: 109.4 });
  });

  it("does nothing while user explicitly paused video", () => {
    const action = evaluateLatencyGuard({
      effectiveLatencySec: 18.0,
      bufferSec: 10.0,
      currentTime: 100,
      liveSyncPosition: 115,
      paused: true,
      currentPlaybackRate: 1.0,
      config,
    });
    expect(action).toEqual({ type: "none" });
  });
});

describe("resolveControllableLatencySec", () => {
  const config = computeLatencyConfig(3.5);

  it("keeps true broadcaster latency on normal streams with synced clocks", () => {
    expect(resolveControllableLatencySec(3.2, 5.4)).toBe(3.2);
  });

  it("filters out 75s broadcaster stream delay so LatencyGuard stays at 1.0x and never loops seek-live", () => {
    const controllable = resolveControllableLatencySec(78.09, 5.63);
    expect(controllable).toBe(3.43);

    const action = evaluateLatencyGuard({
      effectiveLatencySec: controllable,
      bufferSec: 3.8,
      currentTime: 48.46,
      liveSyncPosition: 50.0,
      paused: false,
      currentPlaybackRate: 1.06,
      config,
    });
    expect(action).toEqual({ type: "set-rate", rate: 1.0 });
  });

  it("compensates for slow local PC clocks where raw broadcaster latency reads near 0s or falls back to null", () => {
    expect(resolveControllableLatencySec(0.3, 5.5)).toBe(3.3);
    expect(resolveControllableLatencySec(null, 5.6)).toBe(3.4);
    expect(
      evaluateLatencyGuard({
        effectiveLatencySec: resolveControllableLatencySec(null, 5.6),
        bufferSec: 3.8,
        currentTime: 50,
        liveSyncPosition: 51,
        paused: false,
        currentPlaybackRate: 1.0,
        config,
      })
    ).toEqual({ type: "none" });
  });
});
