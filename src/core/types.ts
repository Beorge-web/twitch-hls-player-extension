export const BRIDGE_SOURCE = "twitch-hls-player" as const;

export type QualityPreference = "source" | "1080p60" | "720p60" | "auto";

export interface CompressorSettings {
  enabled: boolean;
  threshold: number; // -100 .. 0 dB (FFZ default: -50)
  knee: number; // 0 .. 40 dB (FFZ default: 40)
  ratio: number; // 1 .. 20 (FFZ default: 12)
  attack: number; // 0 .. 1 s (FFZ default: 0)
  release: number; // 0 .. 1 s (FFZ default: 0.25)
  gain: number; // 0 .. 3.0 (FFZ default: 1.0 = 100%)
}

export const FFZ_DEFAULT_COMPRESSOR: CompressorSettings = {
  enabled: false,
  threshold: -50,
  knee: 40,
  ratio: 12,
  attack: 0,
  release: 0.25,
  gain: 1.0,
};

export interface ExtensionSettings {
  enabled: boolean;
  targetLatencySec: number; // 2.0 - 5.0 (default 3.5)
  stallTimeoutMs: number; // 700 - 1200 (default 900)
  playlistTimeoutMs: number; // 600 - 1000 (default 800)
  qualityPreference: QualityPreference;
  volume: number; // 0.0 - 1.0
  muted: boolean;
  showHudPill: boolean;
  autoSwitchNode: boolean;
  wheelVolumeControl: boolean;
  compressor: CompressorSettings;
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enabled: true,
  targetLatencySec: 3.5,
  stallTimeoutMs: 900,
  playlistTimeoutMs: 800,
  qualityPreference: "source",
  volume: 1,
  muted: false,
  showHudPill: true,
  autoSwitchNode: true,
  wheelVolumeControl: true,
  compressor: { ...FFZ_DEFAULT_COMPRESSOR },
};

export interface QualityOption {
  index: number;
  label: string;
  height: number;
  fps: number;
  bitrate: number;
  isSource: boolean;
}

export type EngineStatus =
  | "idle"
  | "disabled"
  | "offline"
  | "loading"
  | "playing"
  | "switching-node"
  | "error";

export type TelemetryEventKind =
  | "info"
  | "watchdog"
  | "hedge-win"
  | "node-switch"
  | "error"
  | "stall";

export interface TelemetryLogEntry {
  id: number;
  ts: number;
  kind: TelemetryEventKind;
  message: string;
}

export interface PlayerTelemetry {
  status: EngineStatus;
  channel: string | null;
  active: boolean;
  node: string | null;
  broadcasterLatencySec: number | null;
  liveEdgeLatencySec: number | null;
  bufferSec: number;
  qualityLabel: string;
  qualityIndex: number;
  qualities: QualityOption[];
  hedgedWins: number;
  stallTriggers: number;
  nodeSwitches: number;
  realStalls: number;
  playlistRttMs: number | null;
  playbackRate: number;
  autoplayMuted: boolean;
  compressorActive: boolean;
  compressorReductionDb: number;
  dvrAvailable: boolean;
  dvrActive: boolean;
  streamCreatedAtMs: number | null;
  dvrPositionSec: number | null;
  dvrDurationSec: number | null;
  recentLogs: TelemetryLogEntry[];
  lastError: string | null;
  updatedAt: number;
}

export function createEmptyTelemetry(channel: string | null = null): PlayerTelemetry {
  return {
    status: "idle",
    channel,
    active: false,
    node: null,
    broadcasterLatencySec: null,
    liveEdgeLatencySec: null,
    bufferSec: 0,
    qualityLabel: "Source",
    qualityIndex: -1,
    qualities: [],
    hedgedWins: 0,
    stallTriggers: 0,
    nodeSwitches: 0,
    realStalls: 0,
    playlistRttMs: null,
    playbackRate: 1,
    autoplayMuted: false,
    compressorActive: false,
    compressorReductionDb: 0,
    dvrAvailable: false,
    dvrActive: false,
    streamCreatedAtMs: null,
    dvrPositionSec: null,
    dvrDurationSec: null,
    recentLogs: [],
    lastError: null,
    updatedAt: Date.now(),
  };
}

export function clampCompressorSettings(
  partial?: Partial<CompressorSettings>
): CompressorSettings {
  const merged = { ...FFZ_DEFAULT_COMPRESSOR, ...(partial ?? {}) };
  return {
    enabled: Boolean(merged.enabled),
    threshold: Math.round(clampNumber(merged.threshold, -100, 0, FFZ_DEFAULT_COMPRESSOR.threshold)),
    knee: Math.round(clampNumber(merged.knee, 0, 40, FFZ_DEFAULT_COMPRESSOR.knee)),
    ratio: Math.round(clampNumber(merged.ratio, 1, 20, FFZ_DEFAULT_COMPRESSOR.ratio)),
    attack: round3(clampNumber(merged.attack, 0, 1, FFZ_DEFAULT_COMPRESSOR.attack)),
    release: round3(clampNumber(merged.release, 0, 1, FFZ_DEFAULT_COMPRESSOR.release)),
    gain: round2(clampNumber(merged.gain, 0, 3.0, FFZ_DEFAULT_COMPRESSOR.gain)),
  };
}

export function clampSettings(partial: Partial<ExtensionSettings>): ExtensionSettings {
  const merged = { ...DEFAULT_SETTINGS, ...partial };
  return {
    enabled: Boolean(merged.enabled),
    targetLatencySec: clampNumber(merged.targetLatencySec, 2.0, 5.0, DEFAULT_SETTINGS.targetLatencySec),
    stallTimeoutMs: Math.round(clampNumber(merged.stallTimeoutMs, 700, 1200, DEFAULT_SETTINGS.stallTimeoutMs)),
    playlistTimeoutMs: Math.round(clampNumber(merged.playlistTimeoutMs, 600, 1000, DEFAULT_SETTINGS.playlistTimeoutMs)),
    qualityPreference: isValidQualityPref(merged.qualityPreference)
      ? merged.qualityPreference
      : DEFAULT_SETTINGS.qualityPreference,
    volume: clampNumber(merged.volume, 0, 1, DEFAULT_SETTINGS.volume),
    muted: Boolean(merged.muted),
    showHudPill: Boolean(merged.showHudPill),
    autoSwitchNode: Boolean(merged.autoSwitchNode),
    wheelVolumeControl: Boolean(merged.wheelVolumeControl),
    compressor: clampCompressorSettings(partial.compressor ?? merged.compressor),
  };
}

/**
 * Merges incoming storage settings into a tab's active settings.
 * When `preserveLocalAudio` is true (live broadcasts from other tabs or popup),
 * the tab keeps its own independent `volume` and `muted` state.
 */
export function mergeIncomingSettings(
  current: ExtensionSettings,
  incoming: Partial<ExtensionSettings>,
  preserveLocalAudio: boolean
): ExtensionSettings {
  const next = clampSettings(incoming);
  if (!preserveLocalAudio) {
    return next;
  }
  return {
    ...next,
    volume: current.volume,
    muted: current.muted,
  };
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function isValidQualityPref(v: unknown): v is QualityPreference {
  return v === "source" || v === "1080p60" || v === "720p60" || v === "auto";
}

export type MainToContentMessage =
  | { source: typeof BRIDGE_SOURCE; direction: "main->content"; type: "READY" }
  | { source: typeof BRIDGE_SOURCE; direction: "main->content"; type: "TELEMETRY"; payload: PlayerTelemetry }
  | { source: typeof BRIDGE_SOURCE; direction: "main->content"; type: "SAVE_SETTINGS"; payload: Partial<ExtensionSettings> };

export type ContentToMainMessage =
  | {
      source: typeof BRIDGE_SOURCE;
      direction: "content->main";
      type: "SETTINGS";
      payload: ExtensionSettings;
      initial?: boolean;
    }
  | { source: typeof BRIDGE_SOURCE; direction: "content->main"; type: "COMMAND"; command: BridgeCommand };

export type BridgeCommand =
  | { action: "SWITCH_NODE" }
  | { action: "RESET_PLAYER" }
  | { action: "CLEAR_LOGS" }
  | { action: "SET_ENABLED"; enabled: boolean }
  | { action: "TOGGLE_COMPRESSOR" }
  | { action: "SET_QUALITY"; index: number; preference?: QualityPreference }
  | { action: "GET_TELEMETRY" };
