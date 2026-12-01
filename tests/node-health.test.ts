import { describe, it, expect } from "vitest";
import {
  extractNodeFromMasterPlaylist,
  extractPlaylistNode,
  NodeHealthTracker,
} from "../src/core/node-health";

describe("extractPlaylistNode", () => {
  it("extracts edge POP names from all Twitch playlist URL formats", () => {
    expect(
      extractPlaylistNode("https://eun11.playlist.ttvnw.net/v1/playlist/abc.m3u8")
    ).toBe("eun11");
    expect(
      extractPlaylistNode("https://video-weaver.eun12.hls.ttvnw.net/v1/playlist/xyz.m3u8")
    ).toBe("eun12");
    expect(
      extractPlaylistNode("https://video-edge-c2b123.arn03.abs.hls.ttvnw.net/v1/segment/1.ts")
    ).toBe("arn03");
    expect(
      extractPlaylistNode("https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/123.m3u8")
    ).toBe("fra05");
    expect(
      extractPlaylistNode("https://usher.ttvnw.net/api/channel/hls/test.m3u8")
    ).toBeNull();
  });

  it("extracts edge node from master M3U8 playlist text", () => {
    const master = [
      "#EXTM3U",
      '#EXT-X-TWITCH-INFO:NODE="video-edge"',
      "#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080",
      "https://eun13.playlist.ttvnw.net/v1/playlist/token123.m3u8",
    ].join("\n");
    expect(extractNodeFromMasterPlaylist(master)).toBe("eun13");
  });
});

describe("NodeHealthTracker", () => {
  it("detects degradation on eun11 after sustained stalls within 20s and blacklists it", () => {
    let clock = 1_000;
    const tracker = new NodeHealthTracker({
      windowMs: 20_000,
      degradeThreshold: 4,
      switchCooldownMs: 12_000,
      blacklistTtlMs: 120_000,
      now: () => clock,
    });

    tracker.setCurrentNode("eun11");

    // 1-in-5 occasional stalls (2-3 in 20s) are absorbed silently by hedged retries
    expect(tracker.recordDegradation("segment-stall")).toBe(false);
    clock += 4_000;
    expect(tracker.recordDegradation("segment-stall")).toBe(false);
    clock += 4_000;
    expect(tracker.recordDegradation("segment-stall")).toBe(false);
    clock += 3_000;
    // Sustained degradation (4th stall or playlist stall -> score >= 4) triggers switch!
    expect(tracker.recordDegradation("playlist-stall")).toBe(true);

    expect(tracker.isBlacklisted("eun11")).toBe(true);
    expect(tracker.getBlacklistedNodes()).toContain("eun11");

    // Switching to eun12 clears current events and stays healthy
    tracker.setCurrentNode("eun12");
    expect(tracker.getCurrentNode()).toBe("eun12");
    expect(tracker.isBlacklisted("eun12")).toBe(false);

    // Blacklist expires after TTL
    clock += 121_000;
    expect(tracker.isBlacklisted("eun11")).toBe(false);
  });

  it("prunes stale events outside the 20s sliding window", () => {
    let clock = 10_000;
    const tracker = new NodeHealthTracker({
      windowMs: 20_000,
      degradeThreshold: 3,
      now: () => clock,
    });

    tracker.setCurrentNode("eun11");
    expect(tracker.recordDegradation("segment-stall")).toBe(false);
    clock += 15_000;
    expect(tracker.recordDegradation("segment-stall")).toBe(false);
    // Advance past 20s from the first event so first event expires
    clock += 10_000;
    expect(tracker.recordDegradation("segment-stall")).toBe(false);
    expect(tracker.getSnapshot().recentEvents).toBe(2);
  });

  it("enforces switch cooldown to avoid rapid switch loops", () => {
    let clock = 1_000;
    const tracker = new NodeHealthTracker({
      windowMs: 20_000,
      degradeThreshold: 2,
      switchCooldownMs: 12_000,
      now: () => clock,
    });

    tracker.setCurrentNode("eun11");
    tracker.recordDegradation("segment-stall");
    expect(tracker.recordDegradation("segment-stall")).toBe(true);

    // Immediately experiencing errors within cooldown must NOT trigger another switch yet
    clock += 3_000;
    tracker.setCurrentNode("eun12");
    tracker.recordDegradation("segment-stall");
    expect(tracker.recordDegradation("segment-stall")).toBe(false);

    // After cooldown expires -> triggers cleanly
    clock += 10_000;
    expect(tracker.recordDegradation("segment-stall")).toBe(true);
  });
});
