export interface LatencyConfig {
  /** Target distance from media playlist live edge passed to hls.js */
  liveSyncDuration: number;
  /** Hard maximum distance before hls.js forces a live jump */
  liveMaxLatencyDuration: number;
  /** Smooth playback rate catch-up ceiling managed by our guard */
  maxLiveSyncPlaybackRate: number;
  /** User-facing target latency window (seconds) */
  targetLatencySec: number;
  /** Maximum acceptable latency before soft catch-up kicks in */
  softCatchupThresholdSec: number;
  /** Hard latency threshold where we immediately seek to liveSyncPosition */
  hardSeekThresholdSec: number;
  /** Minimum forward buffer (seconds) required before accelerating playback rate */
  minBufferForSpeedupSec: number;
}

/**
 * Computes tight hls.js live latency configuration for a requested 2.0-5.0s target window.
 *
 * Twitch regular HLS segments are ~2.0s each, and hls.js's extrapolated `liveEdge`
 * typically sits ~1.5-2.5s ahead of `#EXT-X-PROGRAM-DATE-TIME` broadcaster latency.
 * - `liveSyncDuration` keeps >= 2.0s of segment cushion so a 900ms stall + 500ms hedged
 *   retry finishes BEFORE buffer starvation.
 * - Our `evaluateLatencyGuard` tracks true broadcaster latency (falling back to liveEdge)
 *   and enforces a minimum forward buffer floor before speeding up so playback never starves.
 */
export function computeLatencyConfig(targetLatencySec: number): LatencyConfig {
  const clamped = Math.min(5.0, Math.max(2.0, Number.isFinite(targetLatencySec) ? targetLatencySec : 3.5));

  const liveSyncDuration = round2(Math.max(2.0, clamped - 0.5));
  // Twitch's playlist edge in hls.js sits ~2.5-3.2s ahead of true EXT-X-PROGRAM-DATE-TIME
  // broadcaster latency. Give hls.js enough headroom so its internal edge-based panic seek
  // never slashes our buffer cushion while our broadcaster-latency guard holds the 2-5s window.
  const liveMaxLatencyDuration = round2(Math.max(9.5, clamped + 5.0));

  return {
    liveSyncDuration,
    liveMaxLatencyDuration,
    maxLiveSyncPlaybackRate: 1.06,
    targetLatencySec: round2(clamped),
    softCatchupThresholdSec: round2(clamped + 0.5),
    hardSeekThresholdSec: round2(clamped + 3.5),
    // Keep >= 3.2s forward buffer floor at default 3.5s target so 1.06x catch-up never
    // starves the MSE buffer down to ~1.7s where a single 1.5s Chrome background hiccup
    // would silence audio and trigger 5s silent-tab throttling.
    minBufferForSpeedupSec: round2(Math.max(2.6, Math.min(3.4, clamped - 0.3))),
  };
}

export type LatencyAction =
  | { type: "none" }
  | { type: "set-rate"; rate: number }
  | { type: "seek-live"; targetTime: number };

export interface LatencyGuardInput {
  /** True broadcaster latency from EXT-X-PROGRAM-DATE-TIME (or liveEdge fallback) */
  effectiveLatencySec: number | null;
  /** Current forward buffer ahead of playhead in seconds */
  bufferSec: number;
  currentTime: number;
  liveSyncPosition: number | null;
  paused: boolean;
  currentPlaybackRate: number;
  config: LatencyConfig;
}

/**
 * Decides whether to leave playback rate normal, smoothly speed up (1.03x-1.06x)
 * to trim drift, or snap to liveSyncPosition after a large pause/background gap.
 */
export function evaluateLatencyGuard(input: LatencyGuardInput): LatencyAction {
  const {
    effectiveLatencySec,
    bufferSec,
    currentTime,
    liveSyncPosition,
    paused,
    currentPlaybackRate,
    config,
  } = input;

  if (paused || effectiveLatencySec === null || !Number.isFinite(effectiveLatencySec)) {
    return { type: "none" };
  }

  // Huge drift (e.g. tab backgrounded or user paused & resumed far behind) -> snap directly
  if (
    effectiveLatencySec > config.hardSeekThresholdSec &&
    liveSyncPosition !== null &&
    Number.isFinite(liveSyncPosition) &&
    liveSyncPosition > currentTime + 1.0
  ) {
    return { type: "seek-live", targetTime: liveSyncPosition };
  }

  // Protect forward buffer headroom: never speed up if buffer is near the floor
  if (bufferSec < config.minBufferForSpeedupSec) {
    if (currentPlaybackRate !== 1.0) {
      return { type: "set-rate", rate: 1.0 };
    }
    return { type: "none" };
  }

  // Moderate drift above target -> smooth catch-up
  if (effectiveLatencySec > config.softCatchupThresholdSec) {
    const excess = effectiveLatencySec - config.targetLatencySec;
    const desiredRate = excess > 1.2 ? config.maxLiveSyncPlaybackRate : 1.03;
    if (Math.abs(currentPlaybackRate - desiredRate) > 0.005) {
      return { type: "set-rate", rate: desiredRate };
    }
    return { type: "none" };
  }

  // Back within window -> restore normal 1.0x speed
  if (currentPlaybackRate !== 1.0 && effectiveLatencySec <= config.targetLatencySec) {
    return { type: "set-rate", rate: 1.0 };
  }

  return { type: "none" };
}

/**
 * Computes the player-controllable latency (seconds behind the playlist live edge),
 * filtering out uncontrollable broadcaster stream delay (e.g. a streamer's 60-75s
 * OBS/Twitch delay) and local PC clock skew.
 *
 * On a normal Twitch stream with synced clocks, `liveEdgeLatencySec` sits ~1.5-3.0s
 * ahead of `broadcasterLatencySec` (due to hls.js liveEdge extrapolation + 2s segment).
 * If `broadcasterLatencySec` diverges outside `[edge - 3.8, edge + 1.0]`, the raw
 * `Date.now() - EXT-X-PROGRAM-DATE-TIME` figure includes stream delay or clock skew,
 * so we normalize against `liveEdgeLatencySec`.
 */
export function resolveControllableLatencySec(
  broadcasterLatencySec: number | null,
  liveEdgeLatencySec: number | null
): number | null {
  const hasBcast =
    typeof broadcasterLatencySec === "number" && Number.isFinite(broadcasterLatencySec);
  const hasEdge =
    typeof liveEdgeLatencySec === "number" && Number.isFinite(liveEdgeLatencySec);

  if (!hasEdge) {
    return hasBcast ? round2(Math.max(0, broadcasterLatencySec)) : null;
  }

  const edgeNormalized = round2(Math.max(0, liveEdgeLatencySec - 2.2));
  if (!hasBcast) {
    return edgeNormalized;
  }

  if (
    broadcasterLatencySec > liveEdgeLatencySec + 1.0 ||
    broadcasterLatencySec < liveEdgeLatencySec - 3.8
  ) {
    return edgeNormalized;
  }

  return round2(Math.max(0, broadcasterLatencySec));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
