import { describe, it, expect } from "vitest";
import {
  ANTI_SPOILER_FIBER_KEY,
  attachAntiSpoilerFiber,
  detachAntiSpoilerFiber,
} from "../src/main-world/anti-spoiler-compat";

/**
 * Mirrors the exact React fiber traversal algorithm in
 * `twitch-anti-spoiler-extension/src/main-world/twitch-player-latency.ts`
 * to prove 100% compatibility.
 */
function simulateAntiSpoilerReadPlayerStatus(video: Record<string, unknown>):
  | { kind: "live"; latencyMs: number | null }
  | { kind: "vod"; durationSec: number }
  | { kind: "unavailable" } {
  let element: Record<string, unknown> | null = video;
  let fiber: Record<string, unknown> | null = null;

  for (let i = 0; element && i < 20; i++) {
    const key = Object.keys(element).find(
      (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
    );
    if (key) {
      fiber = element[key] as Record<string, unknown>;
      break;
    }
    element = (element.parentElement as Record<string, unknown> | null) ?? null;
  }

  let steps = 0;
  while (fiber && steps < 120) {
    steps++;
    const props = fiber.memoizedProps as Record<string, unknown> | undefined;
    if (props && "mediaPlayerInstance" in props) {
      const player = props.mediaPlayerInstance as {
        getHTMLVideoElement?: () => unknown;
        getDuration?: () => number;
        getPlaybackStats?: () => { hlsLatencyBroadcaster?: number };
        getLiveLatency?: () => number | null;
      };

      const owned = player.getHTMLVideoElement?.();
      if (owned && owned !== video) {
        return { kind: "unavailable" };
      }

      const dur = player.getDuration?.();
      if (typeof dur === "number") {
        if (dur === Infinity) {
          const stats = player.getPlaybackStats?.();
          if (
            stats &&
            typeof stats.hlsLatencyBroadcaster === "number" &&
            Number.isFinite(stats.hlsLatencyBroadcaster) &&
            stats.hlsLatencyBroadcaster >= 0
          ) {
            return { kind: "live", latencyMs: stats.hlsLatencyBroadcaster * 1000 };
          }
          const liveLat = player.getLiveLatency?.();
          if (typeof liveLat === "number" && Number.isFinite(liveLat) && liveLat >= 0) {
            return { kind: "live", latencyMs: liveLat * 1000 };
          }
          return { kind: "live", latencyMs: null };
        }
        if (Number.isFinite(dur) && dur > 0) {
          return { kind: "vod", durationSec: dur };
        }
        return { kind: "unavailable" };
      }
    }
    fiber = (fiber.return as Record<string, unknown> | null) ?? null;
  }

  return { kind: "unavailable" };
}

describe("anti-spoiler-compat", () => {
  it("exposes live status and broadcaster latency directly on our video, blocking ancestor fallback", () => {
    const staleParent = {
      __reactFiber$twitchOld: {
        return: null,
        memoizedProps: {
          mediaPlayerInstance: {
            getHTMLVideoElement: () => ({ otherVideo: true }),
            getDuration: () => Infinity,
          },
        },
      },
    };

    const fakeVideo = { parentElement: staleParent } as unknown as HTMLVideoElement;
    let currentLatency: number | null = 3.25;

    attachAntiSpoilerFiber(fakeVideo, {
      getLatencySec: () => currentLatency,
    });

    // Must be an own enumerable key matching __reactFiber$*
    expect(Object.keys(fakeVideo)).toContain(ANTI_SPOILER_FIBER_KEY);

    expect(
      simulateAntiSpoilerReadPlayerStatus(fakeVideo as unknown as Record<string, unknown>)
    ).toEqual({
      kind: "live",
      latencyMs: 3250,
    });

    // Handles unknown/initializing latency gracefully
    currentLatency = null;
    expect(
      simulateAntiSpoilerReadPlayerStatus(fakeVideo as unknown as Record<string, unknown>)
    ).toEqual({
      kind: "live",
      latencyMs: null,
    });

    // Cleanly detaches on teardown
    detachAntiSpoilerFiber(fakeVideo);
    expect(Object.keys(fakeVideo)).not.toContain(ANTI_SPOILER_FIBER_KEY);
  });
});
