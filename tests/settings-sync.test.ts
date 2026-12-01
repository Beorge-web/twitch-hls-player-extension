import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, mergeIncomingSettings } from "../src/core/types";

describe("mergeIncomingSettings (per-tab audio isolation)", () => {
  it("hydrates volume and muted on initial load (preserveLocalAudio = false)", () => {
    const hydrated = mergeIncomingSettings(
      { ...DEFAULT_SETTINGS, volume: 1, muted: false },
      { ...DEFAULT_SETTINGS, volume: 0.35, muted: true, targetLatencySec: 2.5 },
      false
    );

    expect(hydrated.volume).toBe(0.35);
    expect(hydrated.muted).toBe(true);
    expect(hydrated.targetLatencySec).toBe(2.5);
  });

  it("preserves this tab's volume and muted on cross-tab/popup storage sync", () => {
    const tabLocal = {
      ...DEFAULT_SETTINGS,
      volume: 0.8,
      muted: false,
      targetLatencySec: 3.5,
      showHudPill: true,
    };

    // Another tab muted itself and lowered volume to 0.1, while popup updated latency & HUD pill
    const afterSync = mergeIncomingSettings(
      tabLocal,
      {
        ...DEFAULT_SETTINGS,
        volume: 0.1,
        muted: true,
        targetLatencySec: 2.5,
        showHudPill: false,
      },
      true
    );

    expect(afterSync.volume).toBe(0.8);
    expect(afterSync.muted).toBe(false);
    expect(afterSync.targetLatencySec).toBe(2.5);
    expect(afterSync.showHudPill).toBe(false);
  });

  it("keeps muted tab muted when another tab unmutes itself", () => {
    const mutedBackgroundTab = {
      ...DEFAULT_SETTINGS,
      volume: 0.25,
      muted: true,
    };

    const afterSync = mergeIncomingSettings(
      mutedBackgroundTab,
      { ...DEFAULT_SETTINGS, volume: 0.9, muted: false },
      true
    );

    expect(afterSync.volume).toBe(0.25);
    expect(afterSync.muted).toBe(true);
  });
});
