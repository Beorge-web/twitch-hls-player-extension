export const ANTI_SPOILER_FIBER_KEY = "__reactFiber$twitchHlsPlayer";

export interface AntiSpoilerTelemetryProvider {
  /** True broadcaster latency in seconds (or null if unknown/not ready) */
  getLatencySec: () => number | null;
  /** Returns Infinity for live streams, or finite seconds if VOD */
  getDuration?: () => number;
}

/**
 * Attaches a synthetic MAIN-world React fiber directly onto our light-DOM `<video>` element.
 *
 * Why this is essential for `twitch-anti-spoiler-extension`:
 * 1. `twitch-anti-spoiler-extension` picks the largest visible light-DOM `<video>` and walks
 *    DOM ancestors for the first own enumerable `__reactFiber$*` key in MAIN world.
 * 2. Setting `return: null` prevents falling through to Twitch's paused ancestor `mediaPlayerInstance`
 *    (which would fail `getHTMLVideoElement() === video` and mark telemetry "unavailable").
 * 3. Exposing `getHTMLVideoElement()`, `getDuration() -> Infinity`, `getPlaybackStats().hlsLatencyBroadcaster`,
 *    `getLiveLatency()`, and `getVideoInfo().hls_latency_broadcaster` matches every path checked by
 *    `twitch-player-latency.ts` in `twitch-anti-spoiler-extension`.
 */
export function attachAntiSpoilerFiber(
  video: HTMLVideoElement,
  provider: AntiSpoilerTelemetryProvider
): void {
  const safeLatencySec = (): number | null => {
    const value = provider.getLatencySec();
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return null;
    }
    return value;
  };

  const mediaPlayerInstance = {
    getHTMLVideoElement: () => video,
    getDuration: () => (provider.getDuration ? provider.getDuration() : Infinity),
    getPlaybackStats: () => {
      const latency = safeLatencySec();
      return latency === null ? {} : { hlsLatencyBroadcaster: latency };
    },
    getLiveLatency: () => safeLatencySec(),
    getVideoInfo: () => {
      const latency = safeLatencySec();
      return latency === null
        ? {}
        : { hls_latency_broadcaster: Math.round(latency * 1000) };
    },
  };

  Object.defineProperty(video, ANTI_SPOILER_FIBER_KEY, {
    value: {
      return: null,
      memoizedProps: {
        mediaPlayerInstance,
      },
    },
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function detachAntiSpoilerFiber(video: HTMLVideoElement): void {
  try {
    delete (video as unknown as Record<string, unknown>)[ANTI_SPOILER_FIBER_KEY];
  } catch {
    // ignore
  }
}
