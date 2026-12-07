import Hls, { Events, ErrorTypes, type ErrorData, type Level } from "hls.js";
import hlsWorkerCode from "hls.js/dist/hls.worker.js?raw";
import {
  computeLatencyConfig,
  evaluateLatencyGuard,
  resolveControllableLatencySec,
  type LatencyConfig,
} from "../core/latency";
import { NodeHealthTracker } from "../core/node-health";
import { createResilientLoaderClass } from "../core/resilient-hls-loader";
import {
  workerClearInterval,
  workerClearTimeout,
  workerSetInterval,
  workerSetTimeout,
} from "../core/worker-timer";
import {
  computeRecoveryRetryDelayMs,
  evaluateBackgroundWatchdog,
  evaluateHiddenFatalError,
  evaluatePostWakeCheck,
  evaluateWakeRecovery,
  isUserInitiatedPause,
  resolveSafeLiveSeekTarget,
  shouldSuppressDegradation,
  WAKE_DEGRADATION_GRACE_MS,
} from "../core/visibility-recovery";
import {
  createEmptyTelemetry,
  type ExtensionSettings,
  type PlayerTelemetry,
  type QualityOption,
  type QualityPreference,
  type TelemetryEventKind,
  type TelemetryLogEntry,
} from "../core/types";
import {
  attachAntiSpoilerFiber,
  detachAntiSpoilerFiber,
} from "./anti-spoiler-compat";
import { AudioCompressor } from "./audio-compressor";
import type { TwitchInterceptor } from "./twitch-interceptor";
import {
  UsherClient,
  type CreateClipResult,
  type LiveDvrInfo,
  type VodDvrPlaylistResult,
} from "./usher-client";
import {
  isWorkerMseSupported,
  WorkerHlsAdapter,
} from "./worker-hls-adapter";

export interface HlsEngineCallbacks {
  onTelemetry: (telemetry: PlayerTelemetry) => void;
  onOffline: () => void;
  onFatalFallback?: (reason: string) => void;
  onBeforeStreamSwitch?: () => void;
  onPlaybackFrameReady?: () => void;
}

let cachedHlsTransmuxerWorkerUrl: string | null = null;

function getHlsTransmuxerWorkerUrl(): string | undefined {
  if (cachedHlsTransmuxerWorkerUrl) return cachedHlsTransmuxerWorkerUrl;
  if (
    typeof Blob !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function" ||
    typeof hlsWorkerCode !== "string" ||
    hlsWorkerCode.length < 100
  ) {
    return undefined;
  }
  try {
    const blob = new Blob([hlsWorkerCode], { type: "application/javascript" });
    cachedHlsTransmuxerWorkerUrl = URL.createObjectURL(blob);
    return cachedHlsTransmuxerWorkerUrl;
  } catch {
    return undefined;
  }
}

export class HlsPlayerEngine {
  private readonly interceptor: TwitchInterceptor;
  private readonly usherClient: UsherClient;
  private readonly callbacks: HlsEngineCallbacks;
  private readonly nodeHealth = new NodeHealthTracker();
  private readonly compressor = new AudioCompressor();

  private settings: ExtensionSettings;
  private video: HTMLVideoElement | null = null;
  private hls: Hls | null = null;
  private workerHls: WorkerHlsAdapter | null = null;
  private workerMseDisabled = false;
  private channel: string | null = null;
  private telemetry: PlayerTelemetry = createEmptyTelemetry();
  private latencyConfig: LatencyConfig;

  private prefetchedManifest = new Map<string, string>();
  private sessionAbort: AbortController | null = null;
  private guardTimer: number | null = null;
  private telemetryTimer: number | null = null;

  private isSwitchingNode = false;
  private isSwitchingDvr = false;
  private isStopping = false;
  private hasStartedPlaying = false;
  private hasEverPlayed = false;
  private autoplayMuted = false;
  private clockSkewMs = 0;
  private hasCalibratedClock = false;
  private isCalibratingClock = false;
  private userPaused = false;
  private isFrozen = false;
  private hiddenSinceMs: number | null = null;
  private lastWakeAtMs = 0;
  private hadErrorWhileHidden = false;
  private postWakeTimer: number | null = null;
  private recoveryRetryTimer: number | null = null;
  private recoveryRetryAttempt = 0;
  private lastObservedPlayheadSec = 0;
  private lastPlayheadAdvanceAtMs = 0;
  private lastBufferAppendAtMs = 0;
  private lastGuardTickAtMs = 0;
  private hiddenTelemetrySkipCount = 0;
  private softRecoverTriedForStall = false;
  private lastBackgroundResumeAtMs = 0;
  private keepAliveLockRelease: (() => void) | null = null;
  private keepAliveLockSeq = 0;
  private lastMediaRecoveryAt = 0;
  private activeQualityOverride: number | null = null;
  private nextLogId = 1;
  private logs: TelemetryLogEntry[] = [];
  private dvrInfo: LiveDvrInfo | null = null;
  private dvrPlaylistCache: VodDvrPlaylistResult | null = null;
  private dvrActive = false;
  private pendingDvrStartSec: number | null = null;
  private pendingLiveSnapOnPlay = false;

  private videoListeners: Array<() => void> = [];
  private lifecycleListeners: Array<() => void> = [];

  constructor(
    interceptor: TwitchInterceptor,
    settings: ExtensionSettings,
    callbacks: HlsEngineCallbacks
  ) {
    this.interceptor = interceptor;
    this.usherClient = new UsherClient(interceptor);
    this.settings = { ...settings };
    this.callbacks = callbacks;
    this.latencyConfig = computeLatencyConfig(settings.targetLatencySec);
  }

  public getTelemetry(): PlayerTelemetry {
    return { ...this.telemetry, recentLogs: [...this.logs] };
  }

  public clearLogs(): void {
    this.logs = [];
    this.telemetry = { ...this.telemetry, recentLogs: [], updatedAt: Date.now() };
    this.emitTelemetry();
  }

  private pushLog(kind: TelemetryEventKind, message: string): void {
    const entry: TelemetryLogEntry = {
      id: this.nextLogId++,
      ts: Date.now(),
      kind,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > 30) {
      this.logs.splice(0, this.logs.length - 30);
    }
    this.telemetry = {
      ...this.telemetry,
      recentLogs: [...this.logs],
      updatedAt: Date.now(),
    };
    this.emitTelemetry();
  }

  public logDiagnostic(message: string): void {
    this.pushLog("watchdog", message);
  }

  public getVideo(): HTMLVideoElement | null {
    return this.video;
  }

  public isWorkerMseActive(): boolean {
    return Boolean(this.workerHls?.isActive());
  }

  public isTransmuxerWorkerActive(): boolean {
    if (this.workerHls?.isActive()) return true;
    const sc = (
      this.hls as unknown as {
        streamController?: {
          transmuxer?: { workerContext?: { worker?: Worker } | null } | null;
        } | null;
      } | null
    )?.streamController;
    return Boolean(sc?.transmuxer?.workerContext?.worker);
  }

  private hasActiveEngine(): boolean {
    return Boolean(this.workerHls || this.hls);
  }

  private getActiveLevels(): Level[] {
    return this.workerHls ? this.workerHls.levels : (this.hls?.levels ?? []);
  }

  private getActiveCurrentLevel(): number {
    return this.workerHls ? this.workerHls.currentLevel : (this.hls?.currentLevel ?? -1);
  }

  private setActiveLevels(patch: {
    currentLevel?: number;
    nextLevel?: number;
    loadLevel?: number;
  }): void {
    if (this.workerHls) {
      this.workerHls.setLevels(patch);
      return;
    }
    if (!this.hls) return;
    if (typeof patch.currentLevel === "number") this.hls.currentLevel = patch.currentLevel;
    if (typeof patch.nextLevel === "number") this.hls.nextLevel = patch.nextLevel;
    if (typeof patch.loadLevel === "number") this.hls.loadLevel = patch.loadLevel;
  }

  private startActiveLoad(startPosition = -1): void {
    if (this.workerHls) {
      this.workerHls.startLoad(startPosition);
    } else {
      this.hls?.startLoad(startPosition);
    }
  }

  private updateActiveHlsConfig(patch: {
    liveSyncDuration?: number;
    liveMaxLatencyDuration?: number;
    maxBufferLength?: number;
  }): void {
    if (this.workerHls) {
      this.workerHls.updateConfig(patch);
      return;
    }
    if (!this.hls) return;
    if (typeof patch.liveSyncDuration === "number") {
      this.hls.config.liveSyncDuration = patch.liveSyncDuration;
    }
    if (typeof patch.liveMaxLatencyDuration === "number") {
      this.hls.config.liveMaxLatencyDuration = patch.liveMaxLatencyDuration;
    }
    if (typeof patch.maxBufferLength === "number") {
      this.hls.config.maxBufferLength = patch.maxBufferLength;
    }
  }

  private syncWorkerLoaderTimeouts(): void {
    if (!this.workerHls) return;
    const bg = this.isTabBackgrounded();
    const segMs = bg
      ? Math.max(this.settings.stallTimeoutMs, 1200)
      : this.settings.stallTimeoutMs;
    const plMs = bg
      ? Math.max(this.settings.playlistTimeoutMs, 1100)
      : this.settings.playlistTimeoutMs;
    this.workerHls.updateLoaderTimeouts(segMs, plMs);
  }

  public updateSettings(next: ExtensionSettings): void {
    const latencyChanged = next.targetLatencySec !== this.settings.targetLatencySec;
    const qualityPrefChanged = next.qualityPreference !== this.settings.qualityPreference;
    const volumeChanged = next.volume !== this.settings.volume;
    const mutedChanged = next.muted !== this.settings.muted;
    this.settings = { ...next };

    if (latencyChanged) {
      this.latencyConfig = computeLatencyConfig(next.targetLatencySec);
      if (this.hasActiveEngine() && !this.dvrActive) {
        this.updateActiveHlsConfig({
          liveSyncDuration: this.latencyConfig.liveSyncDuration,
          liveMaxLatencyDuration: Math.max(18, this.latencyConfig.liveMaxLatencyDuration + 8),
        });
      }
    }
    this.syncWorkerLoaderTimeouts();

    if (this.video) {
      if (volumeChanged) this.video.volume = next.volume;
      if (mutedChanged) {
        this.video.muted = next.muted;
        if (this.autoplayMuted) {
          this.autoplayMuted = false;
          this.updateTelemetry({ autoplayMuted: false });
        }
      }
      this.compressor.applySettings(next.compressor);
    }

    if (qualityPrefChanged && this.hasActiveEngine() && this.getActiveLevels().length > 0) {
      this.activeQualityOverride = null;
      this.applyPreferredQuality(this.getActiveLevels());
    }
  }

  /**
   * Explicitly applies user-initiated volume/mute changes even if browser autoplay policy
   * previously forced `video.muted = true` out of sync with `settings.muted`.
   */
  public setAudio(volume: number, muted: boolean): void {
    const safeVol = Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : 1));
    const safeMuted = Boolean(muted);
    this.settings = { ...this.settings, volume: safeVol, muted: safeMuted };
    this.autoplayMuted = false;
    if (this.video) {
      this.video.volume = safeVol;
      this.video.muted = safeMuted;
      if (!safeMuted) {
        this.compressor.resumeIfNeeded();
      }
    }
    this.updateTelemetry({ autoplayMuted: false });
  }

  public async createClip(): Promise<CreateClipResult> {
    const abort = this.sessionAbort;
    if (!this.channel || !abort) {
      return { kind: "error", reason: "Стрим не активен" };
    }
    if (!this.hasCapturedAuth()) {
      return { kind: "unauthenticated" };
    }
    let info = this.dvrInfo;
    if (!info || !info.broadcasterId || !info.streamId) {
      info = await this.usherClient.fetchLiveDvrInfo(this.channel, abort.signal);
      if (abort.signal.aborted || this.sessionAbort !== abort) {
        return { kind: "aborted" };
      }
      if (info) {
        this.dvrInfo = info;
      }
    }
    if (!info?.broadcasterId || !info?.streamId) {
      return { kind: "error", reason: "Не удалось получить данные трансляции" };
    }

    const offsetSeconds =
      this.dvrActive && this.video && Number.isFinite(this.video.currentTime)
        ? Math.max(0, Math.floor(this.video.currentTime))
        : (this.computeLiveDurationSec() ?? 0);

    return this.usherClient.createClip({
      broadcasterId: info.broadcasterId,
      broadcastId: info.streamId,
      offsetSeconds,
      signal: abort.signal,
    });
  }

  public resumeAudioContextIfNeeded(): void {
    this.compressor.resumeIfNeeded();
  }

  public isCompressorActive(): boolean {
    return this.compressor.isActive();
  }

  public hasCapturedAuth(): boolean {
    return Boolean(this.interceptor.getAuthHeaders().authorization);
  }

  public async resetPlayer(): Promise<boolean> {
    const abort = this.sessionAbort;
    if (!this.channel || !this.video || !abort || this.isSwitchingNode || this.isSwitchingDvr) {
      return false;
    }

    this.isSwitchingNode = true;
    this.clearRecoveryRetry();
    this.updateTelemetry({
      status: "loading",
      lastError: null,
    });

    try {
      this.nodeHealth.reset(true);
      this.interceptor.invalidateToken(this.channel);

      const result = await this.usherClient.fetchMasterPlaylist(this.channel, {
        avoidNodes: [],
        forceFreshToken: true,
        maxNodeProbes: 2,
        waitForInterceptedMs: 0,
        signal: abort.signal,
      });

      if (abort.signal.aborted || this.sessionAbort !== abort || !this.video) {
        return false;
      }

      if (result.kind === "offline") {
        this.callbacks.onPlaybackFrameReady?.();
        this.releaseKeepAliveLock();
        this.updateTelemetry({ status: "offline", active: false });
        this.callbacks.onOffline();
        return false;
      }

      if (result.kind !== "live") {
        this.callbacks.onPlaybackFrameReady?.();
        this.pushLog("error", `Сброс плеера не удался: ${result.reason}`);
        this.updateTelemetry({
          status: this.hasActiveEngine() ? "playing" : "error",
          lastError: result.reason,
        });
        return false;
      }

      this.dvrActive = false;
      this.pendingDvrStartSec = null;
      this.dvrPlaylistCache = null;
      this.isSwitchingDvr = false;
      this.userPaused = false;
      this.hadErrorWhileHidden = false;
      this.video.playbackRate = 1.0;

      if (result.node) {
        this.nodeHealth.setCurrentNode(result.node);
      }

      this.telemetry.nodeSwitches += 1;
      this.pushLog(
        "node-switch",
        `Сброс плеера → ${result.node ?? "edge"}`
      );
      this.callbacks.onBeforeStreamSwitch?.();
      this.pendingLiveSnapOnPlay = true;
      this.mountHlsInstance(result.masterUrl, result.manifestText, result.node);
      this.updateTelemetry({
        dvrActive: false,
        dvrPositionSec: this.computeLiveDurationSec(),
      });
      return true;
    } finally {
      if (this.sessionAbort === abort) {
        this.isSwitchingNode = false;
      }
    }
  }

  public async start(channel: string, video: HTMLVideoElement): Promise<boolean> {
    this.stop();

    if (!Hls.isSupported()) {
      this.updateTelemetry({
        status: "error",
        channel,
        active: false,
        lastError: "MediaSource / hls.js not supported in this browser",
      });
      return false;
    }

    this.channel = channel.toLowerCase();
    this.video = video;
    this.isStopping = false;
    this.hasStartedPlaying = false;
    this.hasEverPlayed = false;
    this.autoplayMuted = false;
    this.userPaused = false;
    this.isFrozen = false;
    this.hiddenSinceMs = typeof document !== "undefined" && document.hidden ? Date.now() : null;
    this.lastWakeAtMs = 0;
    this.hadErrorWhileHidden = false;
    this.clearRecoveryRetry();
    this.resetPlayheadTracker();
    this.lastBackgroundResumeAtMs = 0;
    this.activeQualityOverride = null;
    this.dvrInfo = null;
    this.dvrPlaylistCache = null;
    this.dvrActive = false;
    this.pendingDvrStartSec = null;
    this.isSwitchingDvr = false;
    this.nodeHealth.reset(false);

    const abort = new AbortController();
    this.sessionAbort = abort;
    this.telemetry = {
      ...createEmptyTelemetry(this.channel),
      status: "loading",
      active: true,
    };
    this.emitTelemetry();

    // Apply persisted audio state & attach FFZ Web Audio compressor
    video.volume = this.settings.volume;
    video.muted = this.settings.muted;
    this.compressor.attach(video, this.settings.compressor);

    // Attach MAIN-world React fiber for twitch-anti-spoiler-extension compatibility!
    attachAntiSpoilerFiber(video, {
      getLatencySec: () =>
        this.computeBroadcasterLatencySec() ?? this.computeLiveEdgeLatencySec(),
      getDuration: () => Infinity,
    });

    this.bindVideoEvents(video);
    this.bindLifecycleEvents();

    let usherResult = await this.usherClient.fetchMasterPlaylist(this.channel, {
      avoidNodes: this.nodeHealth.getBlacklistedNodes(),
      waitForInterceptedMs: 350,
      signal: abort.signal,
    });

    if (abort.signal.aborted || this.sessionAbort !== abort) {
      return false;
    }

    // One automatic soft retry on transient startup token/usher errors before falling back
    if (usherResult.kind === "error") {
      this.pushLog("watchdog", `Повтор подключения: ${usherResult.reason}`);
      await waitAbortable(1200, abort.signal);
      if (abort.signal.aborted || this.sessionAbort !== abort) {
        return false;
      }
      this.interceptor.invalidateToken(this.channel);
      usherResult = await this.usherClient.fetchMasterPlaylist(this.channel, {
        avoidNodes: [],
        forceFreshToken: false,
        maxNodeProbes: 2,
        waitForInterceptedMs: 600,
        signal: abort.signal,
      });
      if (abort.signal.aborted || this.sessionAbort !== abort) {
        return false;
      }
    }

    if (usherResult.kind === "offline") {
      this.updateTelemetry({
        status: "offline",
        active: false,
        lastError: null,
      });
      this.stopHlsOnly();
      this.callbacks.onOffline();
      return false;
    }

    if (usherResult.kind === "error") {
      this.pushLog("error", `Ошибка запуска: ${usherResult.reason}`);
      this.updateTelemetry({
        status: "error",
        active: false,
        lastError: usherResult.reason,
      });
      this.callbacks.onFatalFallback?.(usherResult.reason);
      return false;
    }

    if (usherResult.node) {
      this.nodeHealth.setCurrentNode(usherResult.node);
    }

    this.pushLog(
      "info",
      `Подключено: ${this.channel} (${usherResult.node ?? "edge"})`
    );
    this.mountHlsInstance(usherResult.masterUrl, usherResult.manifestText, usherResult.node);
    this.startLoops();
    void this.loadDvrInfoAsync(this.channel, abort);
    void this.calibrateClockSkewAsync(abort);
    return true;
  }

  /**
   * Calibrates local PC clock skew against Twitch's same-origin HTTP Date header once per session
   * so `#EXT-X-PROGRAM-DATE-TIME` latency stays accurate even if the OS clock is off.
   */
  private async calibrateClockSkewAsync(abort: AbortController): Promise<void> {
    if (this.hasCalibratedClock || this.isCalibratingClock || abort.signal.aborted) return;
    if (typeof window === "undefined" || !window.location.hostname.endsWith("twitch.tv")) {
      return;
    }
    this.isCalibratingClock = true;
    const timeoutController = new AbortController();
    const onExternalAbort = () => timeoutController.abort();
    abort.signal.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => timeoutController.abort(), 4000);
    try {
      const rawFetch = this.interceptor.getRawFetch();
      const tBefore = Date.now();
      const res = await rawFetch("/robots.txt", {
        method: "GET",
        cache: "no-store",
        signal: timeoutController.signal,
      });
      const tAfter = Date.now();
      const dateHeader = res.headers.get("date");
      if (!dateHeader) return;
      const serverMs = Date.parse(dateHeader);
      if (!Number.isFinite(serverMs)) return;
      const skew = Math.round((tBefore + tAfter) / 2 - serverMs);
      // Only apply non-trivial skew (>= 1.5s) within sanity bounds (< 24h)
      if (Math.abs(skew) >= 1500 && Math.abs(skew) < 86_400_000) {
        this.clockSkewMs = skew;
      } else {
        this.clockSkewMs = 0;
      }
      this.hasCalibratedClock = true;
    } catch {
      // retry on next session if transient
    } finally {
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", onExternalAbort);
      this.isCalibratingClock = false;
    }
  }

  private async loadDvrInfoAsync(channel: string, abort: AbortController): Promise<void> {
    const info = await this.usherClient.fetchLiveDvrInfo(channel, abort.signal);
    if (abort.signal.aborted || this.sessionAbort !== abort || !info) {
      return;
    }
    this.dvrInfo = info;
    const liveDur = this.computeLiveDurationSec();
    this.updateTelemetry({
      dvrAvailable: info.available,
      streamCreatedAtMs: info.createdAtMs,
      dvrDurationSec: liveDur,
      dvrPositionSec: this.dvrActive ? (this.video?.currentTime ?? 0) : liveDur,
    });
  }

  public computeLiveDurationSec(): number | null {
    if (!this.dvrInfo) return null;
    if (this.dvrInfo.createdAtMs !== null) {
      return Math.max(
        this.dvrInfo.lengthSeconds,
        Math.floor((Date.now() - this.clockSkewMs - this.dvrInfo.createdAtMs) / 1000)
      );
    }
    return this.dvrInfo.lengthSeconds > 0 ? this.dvrInfo.lengthSeconds : null;
  }

  public async seekToDvr(targetSec: number): Promise<boolean> {
    const abort = this.sessionAbort;
    if (!abort || !this.video || !this.channel || !this.dvrInfo?.available || !this.dvrInfo.vodId) {
      return false;
    }
    if (this.isSwitchingDvr) return false;

    const liveDur = this.computeLiveDurationSec() ?? this.dvrInfo.lengthSeconds;
    // Seeking within 12s of the live edge returns smoothly to ultra-low-latency Live HLS!
    if (targetSec >= liveDur - 12) {
      return this.returnToLive();
    }

    const clamped = Math.max(0, Math.min(Math.max(0, liveDur - 12), Math.floor(targetSec)));

    // Already in DVR mode: instant seek inside the loaded live-growing VOD playlist!
    if (this.dvrActive && this.hasActiveEngine()) {
      this.video.currentTime = clamped;
      this.video.playbackRate = 1.0;
      if (this.video.paused) {
        this.video.play().catch(() => {});
      }
      this.updateTelemetry({
        dvrPositionSec: clamped,
        dvrDurationSec: liveDur,
      });
      return true;
    }

    // Transition from Live HLS -> Live-growing DVR VOD HLS
    this.isSwitchingDvr = true;
    this.updateTelemetry({ status: "loading", lastError: null });

    try {
      let vodPlaylist = this.dvrPlaylistCache;
      if (!vodPlaylist) {
        vodPlaylist = await this.usherClient.fetchVodDvrPlaylist(
          this.dvrInfo.vodId,
          abort.signal
        );
        if (abort.signal.aborted || this.sessionAbort !== abort) return false;
        if (!vodPlaylist) {
          this.updateTelemetry({
            status: this.hasActiveEngine() ? "playing" : "error",
            lastError: "Запись стрима временно недоступна",
          });
          return false;
        }
        this.dvrPlaylistCache = vodPlaylist;
      }

      this.dvrActive = true;
      this.pendingDvrStartSec = clamped;
      const offsetSec = Math.max(0, Math.round(liveDur - clamped));
      this.pushLog("info", `Откат DVR: -${formatOffsetShort(offsetSec)}`);
      this.mountHlsInstance(
        vodPlaylist.masterUrl,
        vodPlaylist.manifestText,
        "dvr",
        { dvrMode: true, startPosition: clamped }
      );
      this.updateTelemetry({
        dvrActive: true,
        dvrPositionSec: clamped,
        dvrDurationSec: liveDur,
      });
      return true;
    } finally {
      if (this.sessionAbort === abort) {
        this.isSwitchingDvr = false;
      }
    }
  }

  public async seekRelativeDvr(deltaSec: number): Promise<boolean> {
    if (!this.dvrInfo?.available) return false;
    const liveDur = this.computeLiveDurationSec() ?? this.dvrInfo.lengthSeconds;
    const currentPos = this.dvrActive && this.video ? this.video.currentTime : liveDur;
    return this.seekToDvr(currentPos + deltaSec);
  }

  public async returnToLive(): Promise<boolean> {
    const abort = this.sessionAbort;
    if (!abort || !this.video || !this.channel) return false;

    if (!this.dvrActive) {
      this.snapToLive();
      return true;
    }
    if (this.isSwitchingDvr) return false;

    this.isSwitchingDvr = true;
    this.updateTelemetry({ status: "loading", lastError: null });

    try {
      const result = await this.usherClient.fetchMasterPlaylist(this.channel, {
        avoidNodes: this.nodeHealth.getBlacklistedNodes(),
        waitForInterceptedMs: 0,
        signal: abort.signal,
      });
      if (abort.signal.aborted || this.sessionAbort !== abort) return false;
      if (result.kind !== "live") {
        this.updateTelemetry({ status: "error", lastError: result.reason });
        return false;
      }

      this.dvrActive = false;
      this.pendingDvrStartSec = null;
      if (result.node) {
        this.nodeHealth.setCurrentNode(result.node);
      }
      this.pushLog("info", `Возврат в прямой эфир (${result.node ?? "edge"})`);
      this.mountHlsInstance(result.masterUrl, result.manifestText, result.node);
      this.updateTelemetry({
        dvrActive: false,
        dvrPositionSec: this.computeLiveDurationSec(),
      });
      return true;
    } finally {
      if (this.sessionAbort === abort) {
        this.isSwitchingDvr = false;
      }
    }
  }

  public stop(): void {
    this.isStopping = true;
    if (this.sessionAbort) {
      this.sessionAbort.abort();
      this.sessionAbort = null;
    }

    this.clearPostWakeTimer();
    this.clearRecoveryRetry();
    this.releaseKeepAliveLock();
    this.stopLoops();
    this.stopHlsOnly();
    this.compressor.detach();
    this.unbindVideoEvents();
    this.unbindLifecycleEvents();

    if (this.video) {
      detachAntiSpoilerFiber(this.video);
      try {
        this.video.pause();
        this.video.removeAttribute("src");
        this.video.load();
      } catch {
        // ignore
      }
      this.video = null;
    }

    this.prefetchedManifest.clear();
    this.isSwitchingNode = false;
    this.isSwitchingDvr = false;
    this.isStopping = false;
    this.hasStartedPlaying = false;
    this.hasEverPlayed = false;
    this.autoplayMuted = false;
    this.userPaused = false;
    this.callbacks.onPlaybackFrameReady?.();
    this.isFrozen = false;
    this.hiddenSinceMs = null;
    this.lastWakeAtMs = 0;
    this.hadErrorWhileHidden = false;
    this.resetPlayheadTracker();
    this.lastBackgroundResumeAtMs = 0;
    this.channel = null;
    this.dvrInfo = null;
    this.dvrPlaylistCache = null;
    this.dvrActive = false;
    this.pendingDvrStartSec = null;
    this.pendingLiveSnapOnPlay = false;
    this.logs = [];
    this.telemetry = createEmptyTelemetry(null);
  }

  public async switchNode(reason = "manual"): Promise<boolean> {
    const abort = this.sessionAbort;
    if (!this.channel || !this.video || !abort || this.isSwitchingNode) {
      return false;
    }

    this.isSwitchingNode = true;
    const isVisibilityRecovery = reason === "visibility-recovery";
    const isBackgroundRecovery = reason === "background-recovery";
    const isRecovery = isVisibilityRecovery || isBackgroundRecovery;
    const prevNode = this.nodeHealth.getCurrentNode();
    if (!isVisibilityRecovery) {
      this.nodeHealth.markNodeAvoided(prevNode);
    }

    this.updateTelemetry({
      status: isRecovery ? "loading" : "switching-node",
      lastError: null,
    });

    try {
      const avoid = isVisibilityRecovery ? [] : this.nodeHealth.getBlacklistedNodes();
      const result = await this.usherClient.fetchMasterPlaylist(this.channel, {
        avoidNodes: avoid,
        forceFreshToken:
          reason === "fatal-network-error" ||
          reason === "reset-player" ||
          isRecovery,
        maxNodeProbes: isVisibilityRecovery ? 1 : isBackgroundRecovery ? 2 : 4,
        waitForInterceptedMs: 0,
        signal: abort.signal,
      });

      if (abort.signal.aborted || this.sessionAbort !== abort || !this.video) {
        return false;
      }

      if (result.kind === "offline") {
        this.callbacks.onPlaybackFrameReady?.();
        this.clearRecoveryRetry();
        this.releaseKeepAliveLock();
        this.updateTelemetry({ status: "offline", active: false });
        this.callbacks.onOffline();
        return false;
      }

      if (result.kind !== "live") {
        const isFatal = reason === "fatal-network-error";
        if (this.isFrozen) {
          this.hadErrorWhileHidden = true;
          return false;
        }

        // Once the stream has ever played (or hls is active), NEVER tear down our player
        // mid-stream via onFatalFallback; keep the same <video> alive and retry with backoff
        // so background audio or foreground viewing auto-recovers as soon as Twitch responds.
        if (this.hasEverPlayed || this.hasActiveEngine() || this.isTabBackgrounded()) {
          this.hadErrorWhileHidden = this.isTabBackgrounded();
          this.callbacks.onPlaybackFrameReady?.();
          if (!this.isTabBackgrounded() && (isFatal || !this.hasActiveEngine())) {
            this.pushLog("error", `Сбой переключения ноды: ${result.reason}`);
          }
          this.updateTelemetry({
            status: !isFatal && !isRecovery && this.hasActiveEngine() ? "playing" : "loading",
            active: true,
            lastError: result.reason,
          });
          if (!this.userPaused) {
            this.scheduleRecoveryRetry(
              this.isTabBackgrounded() ? "background-recovery" : "fatal-network-error"
            );
          }
          return false;
        }

        this.callbacks.onPlaybackFrameReady?.();
        this.pushLog("error", `Сбой переключения ноды: ${result.reason}`);
        this.updateTelemetry({
          status: "error",
          active: false,
          lastError: result.reason,
        });
        if (isFatal) {
          this.callbacks.onFatalFallback?.(result.reason);
        }
        return false;
      }

      if (result.node) {
        this.nodeHealth.setCurrentNode(result.node);
      }

      this.clearRecoveryRetry();
      this.hadErrorWhileHidden = false;
      if (isVisibilityRecovery) {
        this.pushLog(
          "info",
          `Восстановление потока после фона (${result.node ?? "edge"})`
        );
      } else if (isBackgroundRecovery) {
        this.pushLog(
          "info",
          `Восстановление потока в фоне (${result.node ?? "edge"})`
        );
      } else {
        this.telemetry.nodeSwitches += 1;
        const reasonRu =
          reason === "node-degraded"
            ? "деградация"
            : reason === "node-failure" || reason === "fatal-network-error"
              ? "ошибка сети"
              : reason === "reset-player"
                ? "сброс плеера"
                : "вручную";
        this.pushLog(
          "node-switch",
          `Нода: ${prevNode ?? "?"} → ${result.node ?? "?"} (${reasonRu})`
        );
      }
      if (!this.isTabBackgrounded()) {
        this.callbacks.onBeforeStreamSwitch?.();
      }
      this.mountHlsInstance(result.masterUrl, result.manifestText, result.node);
      this.emitTelemetry();
      return true;
    } finally {
      if (this.sessionAbort === abort) {
        this.isSwitchingNode = false;
      }
    }
  }

  public setQuality(index: number, preference?: QualityPreference): void {
    if (!this.hasActiveEngine()) return;

    if (preference) {
      this.settings.qualityPreference = preference;
    }

    if (index < 0) {
      // Auto ABR
      this.activeQualityOverride = -1;
      this.setActiveLevels({ currentLevel: -1, nextLevel: -1, loadLevel: -1 });
      this.updateTelemetry({
        qualityIndex: -1,
        qualityLabel: "Auto",
      });
      return;
    }

    const levels = this.getActiveLevels();
    if (index >= 0 && index < levels.length) {
      this.activeQualityOverride = index;
      const curLvl = this.getActiveCurrentLevel();
      // Smooth switch at next segment boundary when already playing to avoid buffer flush freeze;
      // lock immediately on initial startup so playback begins at Source without low-res ramp.
      if (this.hasStartedPlaying && curLvl >= 0 && curLvl !== index) {
        this.setActiveLevels({ nextLevel: index, loadLevel: index });
      } else {
        this.setActiveLevels({ currentLevel: index, nextLevel: index, loadLevel: index });
      }

      const opt = this.telemetry.qualities.find((q) => q.index === index);
      this.updateTelemetry({
        qualityIndex: index,
        qualityLabel: opt ? opt.label : formatLevelLabel(levels[index], false),
      });
    }
  }

  public snapToLive(): void {
    this.userPaused = false;
    if (this.dvrActive) {
      void this.returnToLive();
      return;
    }
    if (!this.video || !this.hasActiveEngine()) return;
    const target = this.workerHls ? this.workerHls.liveSyncPosition : (this.hls?.liveSyncPosition ?? null);
    if (typeof target === "number" && Number.isFinite(target) && target > 0) {
      const bufEndAtTarget = this.getBufferedEndAt(target);
      const bufEndAtCurrent = this.getBufferedEndAt(this.video.currentTime);
      let seekTo = target;
      if (
        (bufEndAtTarget === null || bufEndAtTarget - target < 0.4) &&
        !this.video.paused &&
        bufEndAtCurrent !== null &&
        bufEndAtCurrent > this.video.currentTime + 1.0 &&
        target - bufEndAtCurrent < 10
      ) {
        seekTo = Math.min(target, bufEndAtCurrent - 0.5);
      }
      this.video.currentTime = seekTo;
      this.video.playbackRate = 1.0;
    }
    if (this.video.paused) {
      this.playVideoWithFallback();
    }
  }

  public togglePlayPause(): void {
    if (!this.video) return;
    if (this.video.paused) {
      this.userPaused = false;
      this.acquireKeepAliveLock();
      if (this.dvrActive) {
        this.playVideoWithFallback();
      } else {
        this.snapToLive();
      }
    } else {
      this.userPaused = true;
      this.clearRecoveryRetry();
      this.releaseKeepAliveLock();
      this.video.pause();
    }
  }

  private playVideoWithFallback(): void {
    const video = this.video;
    if (!video) return;
    video.play().catch((err: unknown) => {
      // Only force-mute when Chrome autoplay policy explicitly blocks playback with audio;
      // never mute on AbortError from a pause/node-switch interrupting play().
      const name = (err as { name?: string } | null)?.name;
      if (name === "NotAllowedError" && this.video === video && !video.muted) {
        video.muted = true;
        this.autoplayMuted = true;
        this.updateTelemetry({ autoplayMuted: true });
        video.play().catch(() => {});
      }
    });
  }

  private mountHlsInstance(
    masterUrl: string,
    manifestText: string,
    initialNode: string | null,
    mountOpts: { dvrMode?: boolean; startPosition?: number } = {}
  ): void {
    if (!this.video) return;
    const isDvr = Boolean(mountOpts.dvrMode);

    this.hasStartedPlaying = false;
    this.resetPlayheadTracker();
    this.stopHlsOnly();
    this.prefetchedManifest.clear();
    this.prefetchedManifest.set(masterUrl, manifestText);

    const onStallTrigger = (event: {
      kind: "playlist" | "segment" | "other";
      elapsedMs: number;
      phase: "ttfb" | "stream";
      bytesSoFar: number;
    }) => {
      const suppressed = this.isDegradationSuppressed();
      if (!suppressed) {
        this.telemetry.stallTriggers += 1;
      }
      const what = event.kind === "playlist" ? "плейлист" : "сегмент";
      const sizeInfo =
        event.phase === "stream" && event.bytesSoFar > 0
          ? `, ${Math.round(event.bytesSoFar / 1024)}КБ`
          : ", TTFB";
      const bgTag = this.isTabBackgrounded() ? ", фон" : "";
      this.pushLog(
        "watchdog",
        `Watchdog: ${what} завис (${event.elapsedMs}мс${sizeInfo}${bgTag}) → дубль`
      );
    };

    const onLoadComplete = (event: {
      kind: "playlist" | "segment" | "other";
      url: string;
      durationMs: number;
      winnerAttempt: number;
      hedgedWin: boolean;
    }) => {
      if (event.kind === "playlist") {
        const observedNode = this.nodeHealth.observeUrl(event.url);
        if (observedNode) {
          this.telemetry.node = observedNode;
        }
        this.telemetry.playlistRttMs = Math.round(event.durationMs);
      }
      if (event.hedgedWin) {
        this.telemetry.hedgedWins += 1;
        const what = event.kind === "playlist" ? "плейлист" : "сегмент";
        this.pushLog(
          "hedge-win",
          `Спасён ${what} (Hedge #${event.winnerAttempt}, ${Math.round(event.durationMs)}мс)`
        );
        if (!this.isDegradationSuppressed()) {
          const reason =
            event.kind === "playlist" ? "playlist-stall" : "segment-stall";
          const shouldSwitch = this.nodeHealth.recordDegradation(reason);
          if (shouldSwitch && this.settings.autoSwitchNode && !this.isSwitchingNode) {
            void this.switchNode("node-degraded");
          }
        }
      }
    };

    const onLoadFailure = (event: {
      kind: "playlist" | "segment" | "other";
      code: number;
      timedOut: boolean;
    }) => {
      if (event.code === 404) return;
      const what = event.kind === "playlist" ? "плейлист" : "сегмент";
      const detail = event.timedOut
        ? "таймаут"
        : event.code > 0
          ? `HTTP ${event.code}`
          : "обрыв";
      const bgTag = this.isTabBackgrounded() ? " (фон)" : "";
      this.pushLog("error", `Дроп (${what}${bgTag}): ${detail}`);
      if (this.isDegradationSuppressed()) return;
      const reason =
        event.kind === "playlist" ? "playlist-error" : "segment-error";
      const shouldSwitch = this.nodeHealth.recordDegradation(reason);
      if (shouldSwitch && this.settings.autoSwitchNode && !this.isSwitchingNode) {
        void this.switchNode("node-failure");
      }
    };

    const handleFatalHlsError = (
      errorType: ErrorTypes,
      details: string,
      recoverMedia: () => void
    ) => {
      if (typeof document !== "undefined" && (document.hidden || this.isFrozen)) {
        const now = Date.now();
        const hiddenAction = evaluateHiddenFatalError({
          isFrozen: this.isFrozen,
          userPaused: this.userPaused,
          hasEverPlayed: this.hasEverPlayed,
          errorType:
            errorType === ErrorTypes.NETWORK_ERROR
              ? "network"
              : errorType === ErrorTypes.MEDIA_ERROR
                ? "media"
                : "other",
          canRecoverMedia: now - this.lastMediaRecoveryAt > 3000,
        });

        if (hiddenAction.type === "defer-until-visible") {
          this.hadErrorWhileHidden = true;
          return;
        }
        if (hiddenAction.type === "recover-media") {
          this.lastMediaRecoveryAt = now;
          recoverMedia();
          return;
        }
        if (!this.isSwitchingNode) {
          void this.switchNode("background-recovery");
        } else {
          this.hadErrorWhileHidden = true;
        }
        return;
      }

      if (errorType === ErrorTypes.MEDIA_ERROR) {
        const now = Date.now();
        if (now - this.lastMediaRecoveryAt > 3000) {
          this.lastMediaRecoveryAt = now;
          recoverMedia();
          return;
        }
        if (!this.isSwitchingNode) {
          void this.switchNode("visibility-recovery");
          return;
        }
      }

      if (errorType === ErrorTypes.NETWORK_ERROR) {
        if (!this.isSwitchingNode) {
          void this.switchNode("fatal-network-error");
        }
        return;
      }

      this.callbacks.onPlaybackFrameReady?.();
      this.updateTelemetry({
        status: "error",
        lastError: `${errorType}: ${details}`,
      });
    };

    // Primary LIVE playback architecture (matching native Twitch amazon-ivs):
    // Run the entire hls.js engine + MediaSource (MediaSourceHandle) + ResilientHlsLoader +
    // transmuxer inside a Dedicated Web Worker so even a 5-60s main-thread freeze (e.g.
    // Chrome/Windows EcoQoS while scrolling heavy tabs like X.com) NEVER stalls playback!
    if (!isDvr && !this.workerMseDisabled && isWorkerMseSupported()) {
      const bg = this.isTabBackgrounded();
      let adapterRef: WorkerHlsAdapter | null = null;
      const adapter = new WorkerHlsAdapter(
        this.video,
        {
          masterUrl,
          prefetchedManifestText: manifestText,
          isDvr: false,
          startPosition: -1,
          liveSyncDuration: bg
            ? Math.max(4.5, this.latencyConfig.liveSyncDuration + 1.5)
            : this.latencyConfig.liveSyncDuration,
          liveMaxLatencyDuration: Math.max(18, this.latencyConfig.liveMaxLatencyDuration + 8),
          maxBufferLength: bg ? 16 : 10,
          maxMaxBufferLength: 24,
          backBufferLength: 15,
          segmentStallTimeoutMs: bg
            ? Math.max(this.settings.stallTimeoutMs, 1200)
            : this.settings.stallTimeoutMs,
          playlistTimeoutMs: bg
            ? Math.max(this.settings.playlistTimeoutMs, 1100)
            : this.settings.playlistTimeoutMs,
        },
        {
          getTransportFetch: () => this.interceptor.getTransportFetch(),
          hasTestFetchHook: () => this.interceptor.hasTestFetchHook(),
          onManifestParsed: (levels) => {
            if (!adapterRef || this.workerHls !== adapterRef) return;
            const qualities = buildQualityOptions(levels);
            this.telemetry.qualities = qualities;
            this.applyPreferredQuality(levels);
            if (this.video && !this.userPaused) {
              this.playVideoWithFallback();
            }
            this.emitTelemetry();
          },
          onLevelSwitched: (level) => {
            if (!adapterRef || this.workerHls !== adapterRef) return;
            const opt = this.telemetry.qualities.find((q) => q.index === level);
            if (opt) {
              this.telemetry.qualityLabel =
                this.activeQualityOverride === -1 ? `Auto (${opt.label})` : opt.label;
            }
          },
          onBufferActivity: () => {
            if (!adapterRef || this.workerHls !== adapterRef) return;
            this.lastBufferAppendAtMs = Date.now();
          },
          onFatalError: (type, details) => {
            if (!adapterRef || this.workerHls !== adapterRef) return;
            handleFatalHlsError(type, details, () => adapterRef?.recoverMediaError());
          },
          onLoaderStall: (event) => {
            if (!adapterRef || this.workerHls !== adapterRef) return;
            onStallTrigger(event);
          },
          onLoaderComplete: (event) => {
            if (!adapterRef || this.workerHls !== adapterRef) return;
            onLoadComplete(event);
          },
          onLoaderFailure: (event) => {
            if (!adapterRef || this.workerHls !== adapterRef) return;
            onLoadFailure(event);
          },
          onPlayRequest: () => {
            if (!adapterRef || this.workerHls !== adapterRef) return;
            if (!this.userPaused) {
              this.playVideoWithFallback();
            }
          },
          onWorkerCrash: () => {
            if (!adapterRef || this.workerHls !== adapterRef) return;
            this.workerHls = null;
            this.workerMseDisabled = true;
            this.pushLog("watchdog", "Worker MSE перезапуск → резервный режим");
            this.mountHlsInstance(masterUrl, manifestText, initialNode, mountOpts);
          },
        }
      );

      adapterRef = adapter;
      this.workerHls = adapter;
      this.updateTelemetry({
        node: initialNode ?? this.nodeHealth.getCurrentNode(),
        status: "loading",
        active: true,
      });
      return;
    }

    let hlsRef: Hls | null = null;
    const ResilientLoaderClass = createResilientLoaderClass({
      getSegmentStallTimeoutMs: () =>
        this.isTabBackgrounded()
          ? Math.max(this.settings.stallTimeoutMs, 1200)
          : this.settings.stallTimeoutMs,
      getPlaylistTimeoutMs: () =>
        this.isTabBackgrounded()
          ? Math.max(this.settings.playlistTimeoutMs, 1100)
          : this.settings.playlistTimeoutMs,
      maxHedgedAttempts: 3,
      segmentHardTimeoutMs: 5000,
      playlistHardTimeoutMs: 3500,
      fetchFn: (input, init) => this.interceptor.getTransportFetch()(input, init),
      shouldUseWorkerFetch: () => !this.interceptor.hasTestFetchHook(),
      consumePrefetchedManifest: (url) => {
        const cached = this.prefetchedManifest.get(url);
        if (cached !== undefined) {
          this.prefetchedManifest.delete(url);
          return cached;
        }
        return null;
      },
      onStallTrigger: (event) => {
        if (!hlsRef || this.hls !== hlsRef) return;
        onStallTrigger(event);
      },
      onLoadComplete: (event) => {
        if (!hlsRef || this.hls !== hlsRef) return;
        onLoadComplete(event);
      },
      onLoadFailure: (event) => {
        if (!hlsRef || this.hls !== hlsRef) return;
        onLoadFailure(event);
      },
    });

    const workerPath = getHlsTransmuxerWorkerUrl();
    const hls = new Hls({
      loader: ResilientLoaderClass,
      enableWorker: Boolean(workerPath),
      ...(workerPath ? { workerPath } : {}),
      lowLatencyMode: false,
      startPosition: isDvr && typeof mountOpts.startPosition === "number" ? mountOpts.startPosition : -1,
      liveSyncDuration: isDvr ? undefined : this.latencyConfig.liveSyncDuration,
      // Give hls.js generous headroom so its internal LatencyController never forces
      // abrupt unbuffered seeks during background jitter or tab return; our guard manages catch-up.
      liveMaxLatencyDuration: isDvr
        ? undefined
        : Math.max(18, this.latencyConfig.liveMaxLatencyDuration + 8),
      // Let our broadcaster-latency guard control smooth catch-up rate so hls.js's
      // extrapolated edge latency never fights or drains the hedged-retry buffer cushion.
      maxLiveSyncPlaybackRate: 1.0,
      liveDurationInfinity: !isDvr,
      maxBufferLength: isDvr ? 24 : (this.isTabBackgrounded() ? 16 : 10),
      maxMaxBufferLength: isDvr ? 36 : 24,
      backBufferLength: isDvr ? 30 : 15,
      maxBufferHole: 0.5,
      nudgeOffset: 0.1,
      nudgeMaxRetry: 5,
      capLevelToPlayerSize: false,
      testBandwidth: false,
      manifestLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 3500,
          maxLoadTimeMs: 4000,
          timeoutRetry: { maxNumRetry: 2, retryDelayMs: 250, maxRetryDelayMs: 1000 },
          errorRetry: { maxNumRetry: 2, retryDelayMs: 300, maxRetryDelayMs: 1000 },
        },
      },
      playlistLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 3000,
          maxLoadTimeMs: 3500,
          timeoutRetry: { maxNumRetry: 3, retryDelayMs: 200, maxRetryDelayMs: 1000 },
          errorRetry: { maxNumRetry: 3, retryDelayMs: 250, maxRetryDelayMs: 1000 },
        },
      },
      fragLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 4000,
          maxLoadTimeMs: 5000,
          timeoutRetry: { maxNumRetry: 2, retryDelayMs: 150, maxRetryDelayMs: 800 },
          errorRetry: { maxNumRetry: 2, retryDelayMs: 200, maxRetryDelayMs: 800 },
        },
      },
    });

    hlsRef = hls;
    this.hls = hls;

    const markBufferActivity = () => {
      if (this.hls !== hls) return;
      this.lastBufferAppendAtMs = Date.now();
    };
    hls.on(Events.BUFFER_APPENDING, markBufferActivity);
    hls.on(Events.BUFFER_APPENDED, markBufferActivity);

    hls.on(Events.MANIFEST_PARSED, () => {
      if (this.hls !== hls) return;
      const qualities = buildQualityOptions(hls.levels);
      this.telemetry.qualities = qualities;
      this.applyPreferredQuality(hls.levels);

      if (this.video && !this.userPaused) {
        this.playVideoWithFallback();
      }
      this.emitTelemetry();
    });

    hls.on(Events.LEVEL_SWITCHED, (_event, data) => {
      if (this.hls !== hls) return;
      const opt = this.telemetry.qualities.find((q) => q.index === data.level);
      if (opt) {
        this.telemetry.qualityLabel =
          this.activeQualityOverride === -1 ? `Auto (${opt.label})` : opt.label;
      }
    });

    hls.on(Events.ERROR, (_event, data: ErrorData) => {
      if (this.hls !== hls || !data.fatal) return;
      handleFatalHlsError(data.type, data.details, () => hls.recoverMediaError());
    });

    hls.attachMedia(this.video);
    hls.on(Events.MEDIA_ATTACHED, () => {
      if (this.hls !== hls) return;
      hls.loadSource(masterUrl);
    });

    this.updateTelemetry({
      node: initialNode ?? this.nodeHealth.getCurrentNode(),
      status: "loading",
      active: true,
    });
  }

  private applyPreferredQuality(levels: Level[]): void {
    const options = buildQualityOptions(levels);
    this.telemetry.qualities = options;

    if (options.length === 0) return;

    if (this.activeQualityOverride !== null) {
      this.setQuality(this.activeQualityOverride);
      return;
    }

    const pref = this.settings.qualityPreference;
    if (pref === "auto") {
      this.setQuality(-1, "auto");
      return;
    }

    const sourceOpt = options.find((o) => o.isSource) ?? options[0];

    if (pref === "source") {
      this.setQuality(sourceOpt.index, "source");
      return;
    }

    const targetHeight = pref === "1080p60" ? 1080 : 720;
    const exactMatch =
      options.find((o) => o.height === targetHeight && o.fps >= 50) ??
      options.find((o) => o.height === targetHeight) ??
      sourceOpt;

    this.setQuality(exactMatch.index, pref);
  }

  private bindVideoEvents(video: HTMLVideoElement): void {
    this.unbindVideoEvents();

    const onPlay = () => {
      this.userPaused = false;
      this.acquireKeepAliveLock();
    };

    const onPause = () => {
      const userOriginated = isUserInitiatedPause({
        visibilityState:
          typeof document !== "undefined" ? document.visibilityState : "visible",
        isFrozen: this.isFrozen,
        inPictureInPicture:
          typeof document !== "undefined" &&
          document.pictureInPictureElement === video,
        internalTransition:
          this.isStopping || this.isSwitchingNode || this.isSwitchingDvr,
        hasStartedPlaying: this.hasStartedPlaying,
      });
      if (userOriginated) {
        this.userPaused = true;
        this.clearRecoveryRetry();
        this.releaseKeepAliveLock();
      } else if (
        this.hasEverPlayed &&
        !this.isStopping &&
        !this.isSwitchingNode &&
        !this.isSwitchingDvr &&
        !this.isFrozen &&
        typeof document !== "undefined" &&
        document.hidden &&
        !video.muted &&
        video.volume > 0
      ) {
        this.pushLog("watchdog", "Браузер поставил видео на паузу в фоне → авто-возобновление");
        this.lastBackgroundResumeAtMs = Date.now();
        this.compressor.resumeIfNeeded();
        this.playVideoWithFallback();
      }
    };

    const onPlaying = () => {
      this.hasStartedPlaying = true;
      this.hasEverPlayed = true;
      this.userPaused = false;
      this.hadErrorWhileHidden = false;
      this.clearRecoveryRetry();
      this.acquireKeepAliveLock();
      this.resetPlayheadTracker(video.currentTime);
      if (this.pendingLiveSnapOnPlay && this.hasActiveEngine() && !this.dvrActive) {
        this.pendingLiveSnapOnPlay = false;
        const target = this.workerHls
          ? this.workerHls.liveSyncPosition
          : (this.hls?.liveSyncPosition ?? null);
        if (
          typeof target === "number" &&
          Number.isFinite(target) &&
          target > video.currentTime + 0.35
        ) {
          const bufEnd = this.getBufferedEndAt(video.currentTime);
          const safeTarget =
            bufEnd !== null ? Math.min(target, bufEnd - 0.4) : target;
          if (safeTarget > video.currentTime + 0.25) {
            video.currentTime = safeTarget;
          }
        }
      }
      this.callbacks.onPlaybackFrameReady?.();
      if (!this.isSwitchingNode) {
        this.updateTelemetry({ status: "playing", lastError: null });
      }
    };

    const onWaiting = () => {
      if (
        this.hasStartedPlaying &&
        !this.isSwitchingNode &&
        !video.paused &&
        !video.seeking &&
        video.readyState < 3
      ) {
        if (!this.isDegradationSuppressed()) {
          this.telemetry.realStalls += 1;
        }
        const buf = this.computeForwardBufferSec();
        const bgTag = this.isTabBackgrounded() ? ", фон" : "";
        this.pushLog("stall", `Буферизация (waiting${bgTag}, буфер ${buf.toFixed(1)}с)`);
      }
    };

    const onEmptied = () => {
      if (
        this.hasStartedPlaying &&
        !this.isSwitchingNode &&
        !this.isSwitchingDvr &&
        !this.isStopping
      ) {
        this.pushLog(
          "error",
          `Сброс видео-буфера (emptied${this.isTabBackgrounded() ? ", фон" : ""})`
        );
      }
    };

    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("emptied", onEmptied);

    this.videoListeners = [
      () => video.removeEventListener("play", onPlay),
      () => video.removeEventListener("pause", onPause),
      () => video.removeEventListener("playing", onPlaying),
      () => video.removeEventListener("waiting", onWaiting),
      () => video.removeEventListener("emptied", onEmptied),
    ];
  }

  private unbindVideoEvents(): void {
    for (const off of this.videoListeners) {
      off();
    }
    this.videoListeners = [];
  }

  private bindLifecycleEvents(): void {
    this.unbindLifecycleEvents();
    if (typeof document === "undefined" || typeof window === "undefined") return;

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        if (this.hiddenSinceMs === null) {
          this.hiddenSinceMs = Date.now();
        }
        this.clearPostWakeTimer();
        // Immediately reset any elevated catch-up playbackRate so background
        // playback never drains the forward buffer to zero!
        if (this.video && Math.abs(this.video.playbackRate - 1.0) > 0.005) {
          this.video.playbackRate = 1.0;
        }
        if (this.hasActiveEngine() && !this.dvrActive) {
          this.updateActiveHlsConfig({
            maxBufferLength: 16,
            liveSyncDuration: Math.max(4.5, this.latencyConfig.liveSyncDuration + 1.5),
          });
        }
        this.syncWorkerLoaderTimeouts();
      } else if (this.hiddenSinceMs !== null || this.isFrozen || this.hadErrorWhileHidden) {
        this.handleWakeUp(false);
      }
    };

    const onFreeze = () => {
      this.isFrozen = true;
      if (this.hiddenSinceMs === null) {
        this.hiddenSinceMs = Date.now();
      }
      this.clearPostWakeTimer();
      this.clearRecoveryRetry();
      this.pushLog("watchdog", "Chrome заморозил вкладку (Page Freeze)");
    };

    const onResume = () => {
      this.isFrozen = false;
      this.pushLog("info", "Вкладка разморожена (resume)");
      if (document.visibilityState === "visible") {
        this.handleWakeUp(true);
      } else if (
        this.hadErrorWhileHidden &&
        this.hasEverPlayed &&
        !this.userPaused &&
        !this.isSwitchingNode
      ) {
        void this.switchNode("background-recovery");
      }
    };

    const onOnline = () => {
      if (
        !this.isFrozen &&
        !this.userPaused &&
        !this.isSwitchingNode &&
        (this.recoveryRetryTimer !== null || this.hadErrorWhileHidden)
      ) {
        this.clearRecoveryRetry();
        void this.switchNode(
          this.isTabBackgrounded() ? "background-recovery" : "visibility-recovery"
        );
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("freeze", onFreeze);
    document.addEventListener("resume", onResume);
    window.addEventListener("online", onOnline);

    this.lifecycleListeners = [
      () => document.removeEventListener("visibilitychange", onVisibilityChange),
      () => document.removeEventListener("freeze", onFreeze),
      () => document.removeEventListener("resume", onResume),
      () => window.removeEventListener("online", onOnline),
    ];
  }

  private unbindLifecycleEvents(): void {
    for (const off of this.lifecycleListeners) {
      off();
    }
    this.lifecycleListeners = [];
  }

  private clearPostWakeTimer(): void {
    if (this.postWakeTimer !== null) {
      workerClearTimeout(this.postWakeTimer);
      this.postWakeTimer = null;
    }
  }

  private clearRecoveryRetry(): void {
    if (this.recoveryRetryTimer !== null) {
      workerClearTimeout(this.recoveryRetryTimer);
      this.recoveryRetryTimer = null;
    }
    this.recoveryRetryAttempt = 0;
  }

  private scheduleRecoveryRetry(reason: "background-recovery" | "fatal-network-error"): void {
    if (!this.sessionAbort || this.isStopping || this.isFrozen || this.userPaused) return;
    if (this.recoveryRetryTimer !== null) return;
    if (this.recoveryRetryAttempt >= 12) return;

    const delayMs = computeRecoveryRetryDelayMs(this.recoveryRetryAttempt);
    this.recoveryRetryAttempt += 1;

    this.recoveryRetryTimer = workerSetTimeout(() => {
      this.recoveryRetryTimer = null;
      if (!this.sessionAbort || this.isStopping || this.isFrozen || this.userPaused) return;
      if (this.isSwitchingNode) return;
      void this.switchNode(this.isTabBackgrounded() ? "background-recovery" : reason);
    }, delayMs);
  }

  private resetPlayheadTracker(currentTime = 0): void {
    this.lastObservedPlayheadSec = Number.isFinite(currentTime) ? currentTime : 0;
    this.lastPlayheadAdvanceAtMs = Date.now();
    this.lastBufferAppendAtMs = 0;
    this.lastGuardTickAtMs = Date.now();
    this.softRecoverTriedForStall = false;
  }

  private acquireKeepAliveLock(): void {
    if (this.keepAliveLockRelease || this.isStopping || this.userPaused) return;
    if (typeof navigator === "undefined" || !navigator.locks?.request) return;

    const lockName = `thp-live-${++this.keepAliveLockSeq}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    let resolver: (() => void) | null = null;

    const release = () => {
      if (settled) return;
      settled = true;
      if (this.keepAliveLockRelease === release) {
        this.keepAliveLockRelease = null;
      }
      resolver?.();
      resolver = null;
    };

    this.keepAliveLockRelease = release;

    try {
      void navigator.locks
        .request(lockName, () => {
          if (settled) return Promise.resolve();
          return new Promise<void>((resolve) => {
            resolver = resolve;
          });
        })
        .catch(() => {
          release();
        });
    } catch {
      release();
    }
  }

  private releaseKeepAliveLock(): void {
    this.keepAliveLockRelease?.();
    this.keepAliveLockRelease = null;
  }

  private findNextBufferedRangeStart(timeSec: number): number | null {
    if (!this.video) return null;
    const { buffered } = this.video;
    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i);
      if (start > timeSec + 0.05) {
        return start;
      }
    }
    return null;
  }

  private isTabBackgrounded(): boolean {
    return (typeof document !== "undefined" && document.hidden) || this.isFrozen;
  }

  private isDegradationSuppressed(): boolean {
    return shouldSuppressDegradation({
      isHidden: typeof document !== "undefined" && document.hidden,
      isFrozen: this.isFrozen,
      nowMs: Date.now(),
      lastWakeAtMs: this.lastWakeAtMs,
    });
  }

  private handleWakeUp(fromFreezeEvent: boolean): void {
    if (!this.video || !this.channel || !this.sessionAbort) return;

    const now = Date.now();
    const hiddenDurationMs =
      this.hiddenSinceMs !== null ? Math.max(0, now - this.hiddenSinceMs) : 0;
    const wasFrozen = fromFreezeEvent || this.isFrozen;

    this.hiddenSinceMs = null;
    this.isFrozen = false;
    this.lastWakeAtMs = now;
    this.hiddenTelemetrySkipCount = 0;
    this.clearPostWakeTimer();
    this.resetPlayheadTracker(this.video.currentTime);
    if (this.hasActiveEngine() && !this.dvrActive) {
      this.updateActiveHlsConfig({
        maxBufferLength: 10,
        liveSyncDuration: this.latencyConfig.liveSyncDuration,
      });
    }
    this.syncWorkerLoaderTimeouts();
    this.compressor.resumeIfNeeded();
    this.refreshAndEmitTelemetry();

    if (this.recoveryRetryTimer !== null && !this.userPaused && !this.isSwitchingNode) {
      this.clearRecoveryRetry();
      this.hadErrorWhileHidden = true;
    }

    const action = evaluateWakeRecovery({
      userPaused: this.userPaused,
      dvrActive: this.dvrActive,
      videoPaused: this.video.paused,
      readyState: this.video.readyState,
      bufferSec: this.computeForwardBufferSec(),
      effectiveLatencySec: resolveControllableLatencySec(
        this.computeBroadcasterLatencySec(),
        this.dvrActive ? null : this.computeLiveEdgeLatencySec()
      ),
      hardSeekThresholdSec: this.latencyConfig.hardSeekThresholdSec,
      hiddenDurationMs,
      wasFrozen,
      hadErrorWhileHidden: this.hadErrorWhileHidden,
      status: this.telemetry.status,
    });

    if (action.type === "none") return;

    if (action.type === "reload-stream") {
      this.hadErrorWhileHidden = false;
      void this.switchNode(action.reason);
      return;
    }

    if (action.type === "play") {
      this.playVideoWithFallback();
      return;
    }

    if (action.type === "restart-load-and-play") {
      this.startActiveLoad(-1);
      this.snapToLive();
      this.schedulePostWakeCheck();
      return;
    }

    if (action.type === "snap-and-play") {
      this.snapToLive();
      this.schedulePostWakeCheck();
    }
  }

  private schedulePostWakeCheck(): void {
    this.clearPostWakeTimer();
    if (!this.video) return;

    const timeBeforeSec = this.video.currentTime;

    this.postWakeTimer = workerSetTimeout(() => {
      this.postWakeTimer = null;
      if (!this.video || !this.hasActiveEngine() || !this.sessionAbort) return;

      const action = evaluatePostWakeCheck({
        userPaused: this.userPaused,
        dvrActive: this.dvrActive,
        visible: typeof document === "undefined" || document.visibilityState === "visible",
        isSwitching: this.isSwitchingNode || this.isSwitchingDvr,
        videoPaused: this.video.paused,
        readyState: this.video.readyState,
        bufferSec: this.computeForwardBufferSec(),
        status: this.telemetry.status,
        timeBeforeSec,
        timeAfterSec: this.video.currentTime,
      });

      if (action.type === "none") return;

      if (action.type === "play") {
        this.playVideoWithFallback();
        return;
      }

      if (action.type === "reload-stream") {
        void this.switchNode(action.reason);
      }
    }, 5000);
  }

  private startLoops(): void {
    this.stopLoops();

    this.guardTimer = workerSetInterval(() => {
      this.tickLatencyGuard();
    }, 800);

    this.telemetryTimer = workerSetInterval(() => {
      // While hidden, emit periodic telemetry every 3s instead of every 500ms to cut
      // unnecessary postMessage + extension IPC churn on the background main thread.
      if (typeof document !== "undefined" && document.hidden) {
        this.hiddenTelemetrySkipCount += 1;
        if (this.hiddenTelemetrySkipCount < 6) {
          return;
        }
        this.hiddenTelemetrySkipCount = 0;
      } else {
        this.hiddenTelemetrySkipCount = 0;
      }
      this.refreshAndEmitTelemetry();
    }, 500);
  }

  private stopLoops(): void {
    if (this.guardTimer !== null) {
      workerClearInterval(this.guardTimer);
      this.guardTimer = null;
    }
    if (this.telemetryTimer !== null) {
      workerClearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
  }

  private tickLatencyGuard(): void {
    if (!this.video || !this.hasActiveEngine() || this.dvrActive) return;
    if (this.isFrozen) return;

    const now = Date.now();
    const isHidden = typeof document !== "undefined" && document.hidden;

    if (this.lastGuardTickAtMs > 0) {
      const tickGapMs = now - this.lastGuardTickAtMs;
      if (tickGapMs >= 6000) {
        this.pushLog(
          "watchdog",
          `Главный поток спал ${Math.round(tickGapMs / 1000)}с (${isHidden ? "фон" : "возврат"})`
        );
      }
    }
    this.lastGuardTickAtMs = now;

    // Track whether the playhead is actually advancing (catches silent MSE stalls even in background)
    if (
      this.video.paused ||
      this.isSwitchingNode ||
      this.isSwitchingDvr ||
      Math.abs(this.video.currentTime - this.lastObservedPlayheadSec) >= 0.05
    ) {
      this.lastObservedPlayheadSec = this.video.currentTime;
      this.lastPlayheadAdvanceAtMs = now;
      this.softRecoverTriedForStall = false;
    }

    const stuckDurationMs =
      this.lastPlayheadAdvanceAtMs > 0 ? Math.max(0, now - this.lastPlayheadAdvanceAtMs) : 0;
    const currentBufferSec = this.computeForwardBufferSec();
    const msSinceLastAppend =
      this.lastBufferAppendAtMs > 0
        ? Math.max(0, now - this.lastBufferAppendAtMs)
        : Number.POSITIVE_INFINITY;

    const wdAction = evaluateBackgroundWatchdog({
      isHidden,
      isFrozen: this.isFrozen,
      userPaused: this.userPaused,
      dvrActive: this.dvrActive,
      isSwitching: this.isSwitchingNode || this.isSwitchingDvr,
      hasEverPlayed: this.hasEverPlayed,
      videoPaused: this.video.paused,
      videoMuted: this.video.muted,
      videoVolume: this.video.volume,
      playbackRate: this.video.playbackRate,
      readyState: this.video.readyState,
      currentTime: this.video.currentTime,
      bufferSec: currentBufferSec,
      msSinceLastAppend,
      stuckDurationMs,
      nextBufferedRangeStart: this.findNextBufferedRangeStart(this.video.currentTime),
      alreadyTriedSoftRecover: this.softRecoverTriedForStall,
      canAttemptResume: now - this.lastBackgroundResumeAtMs > 2000,
    });

    if (wdAction.type === "reset-rate") {
      this.video.playbackRate = 1.0;
    } else if (wdAction.type === "resume-play") {
      this.lastBackgroundResumeAtMs = now;
      this.compressor.resumeIfNeeded();
      this.playVideoWithFallback();
      return;
    } else if (wdAction.type === "nudge-buffer") {
      this.softRecoverTriedForStall = true;
      this.video.currentTime = wdAction.targetTime;
      return;
    } else if (wdAction.type === "restart-load") {
      this.softRecoverTriedForStall = true;
      // Non-destructive load restart ONLY — NEVER call hls.recoverMediaError() here,
      // because recoverMediaError() detaches MediaSource, fires video.emptied, wipes
      // freshly appended segments, and turns the player solid black!
      this.startActiveLoad(-1);
      return;
    } else if (wdAction.type === "reload-stream") {
      this.softRecoverTriedForStall = false;
      this.lastPlayheadAdvanceAtMs = now;
      void this.switchNode(isHidden ? "background-recovery" : "visibility-recovery");
      return;
    }

    if (isHidden) {
      return;
    }

    // Safety net: if Chrome paused our `<video>` during backgrounding/sleep without
    // firing `resume`, automatically resume live playback once visible.
    if (
      this.video.paused &&
      !this.userPaused &&
      !this.isSwitchingNode &&
      !this.isSwitchingDvr &&
      this.hasStartedPlaying
    ) {
      this.snapToLive();
      return;
    }

    const broadcasterLatency = this.computeBroadcasterLatencySec();
    const liveEdgeLatency = this.computeLiveEdgeLatencySec();
    const effectiveLatency = resolveControllableLatencySec(
      broadcasterLatency,
      liveEdgeLatency
    );
    const bufferSec = this.computeForwardBufferSec();
    const action = evaluateLatencyGuard({
      effectiveLatencySec: effectiveLatency,
      bufferSec,
      currentTime: this.video.currentTime,
      liveSyncPosition: this.workerHls
        ? this.workerHls.liveSyncPosition
        : (this.hls?.liveSyncPosition ?? null),
      paused: this.video.paused,
      currentPlaybackRate: this.video.playbackRate,
      config: this.latencyConfig,
    });

    if (action.type === "seek-live") {
      const safeTarget = resolveSafeLiveSeekTarget({
        currentTime: this.video.currentTime,
        targetTime: action.targetTime,
        bufferedEndAtTarget: this.getBufferedEndAt(action.targetTime),
        bufferedEndAtCurrent: this.getBufferedEndAt(this.video.currentTime),
        effectiveLatencySec: effectiveLatency ?? 0,
        inWakeGrace:
          this.lastWakeAtMs > 0 && now - this.lastWakeAtMs < WAKE_DEGRADATION_GRACE_MS,
      });
      if (safeTarget !== null) {
        this.video.currentTime = safeTarget;
        this.video.playbackRate = 1.0;
      } else if (bufferSec >= this.latencyConfig.minBufferForSpeedupSec) {
        this.video.playbackRate = this.latencyConfig.maxLiveSyncPlaybackRate;
      } else if (this.video.playbackRate !== 1.0) {
        this.video.playbackRate = 1.0;
      }
    } else if (action.type === "set-rate") {
      this.video.playbackRate = action.rate;
    }
  }

  private refreshAndEmitTelemetry(): void {
    const liveEdgeLatency = this.dvrActive ? null : this.computeLiveEdgeLatencySec();
    const broadcasterLatency = this.computeBroadcasterLatencySec();
    const bufferSec = this.computeForwardBufferSec();
    const liveDur = this.computeLiveDurationSec();
    const rawVideoPos = Math.max(0, Math.floor(this.video?.currentTime ?? 0));
    if (this.dvrActive && rawVideoPos > 0) {
      this.pendingDvrStartSec = null;
    }
    const dvrPos = this.dvrActive
      ? (rawVideoPos > 0 ? rawVideoPos : (this.pendingDvrStartSec ?? 0))
      : liveDur;

    this.telemetry = {
      ...this.telemetry,
      node: this.dvrActive ? "dvr" : (this.nodeHealth.getCurrentNode() ?? this.telemetry.node),
      broadcasterLatencySec: broadcasterLatency,
      liveEdgeLatencySec: liveEdgeLatency,
      bufferSec,
      playbackRate: this.video ? Math.round(this.video.playbackRate * 100) / 100 : 1,
      autoplayMuted: Boolean(this.autoplayMuted && this.video?.muted),
      compressorActive: this.compressor.isActive(),
      compressorReductionDb: this.compressor.getReductionDb(),
      dvrAvailable: Boolean(this.dvrInfo?.available),
      dvrActive: this.dvrActive,
      streamCreatedAtMs: this.dvrInfo?.createdAtMs ?? null,
      dvrDurationSec: liveDur,
      dvrPositionSec: dvrPos,
      updatedAt: Date.now(),
    };
    this.emitTelemetry();
  }

  private computeLiveEdgeLatencySec(): number | null {
    const lat = this.workerHls ? this.workerHls.latency : (this.hls?.latency ?? null);
    if (typeof lat === "number" && Number.isFinite(lat) && lat >= 0) {
      return Math.round(lat * 100) / 100;
    }
    return null;
  }

  private computeBroadcasterLatencySec(): number | null {
    if (!this.hasActiveEngine()) return null;

    const playingDate = this.workerHls
      ? this.workerHls.playingDate
      : (this.hls?.playingDate ?? null);
    if (playingDate instanceof Date) {
      const diffSec = (Date.now() - this.clockSkewMs - playingDate.getTime()) / 1000;
      const maxCap = this.dvrActive ? 86_400 : 300;
      if (Number.isFinite(diffSec) && diffSec >= 0 && diffSec < maxCap) {
        return Math.round(diffSec * 100) / 100;
      }
    }

    if (this.dvrActive && this.video) {
      const liveDur = this.computeLiveDurationSec();
      if (liveDur !== null) {
        return Math.max(0, Math.round((liveDur - this.video.currentTime) * 100) / 100);
      }
    }

    return null;
  }

  private getBufferedEndAt(timeSec: number): number | null {
    if (!this.video) return null;
    const { buffered } = this.video;
    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (timeSec >= start - 0.1 && timeSec <= end + 0.1) {
        return end;
      }
    }
    return null;
  }

  private computeForwardBufferSec(): number {
    if (!this.video) return 0;
    const { buffered, currentTime } = this.video;
    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (currentTime >= start - 0.1 && currentTime <= end + 0.1) {
        return Math.max(0, Math.round((end - currentTime) * 100) / 100);
      }
    }
    return 0;
  }

  private stopHlsOnly(): void {
    if (this.workerHls) {
      try {
        this.workerHls.destroy();
      } catch {
        // ignore
      }
      this.workerHls = null;
    }
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch {
        // ignore
      }
      this.hls = null;
    }
  }

  private updateTelemetry(patch: Partial<PlayerTelemetry>): void {
    this.telemetry = {
      ...this.telemetry,
      ...patch,
      updatedAt: Date.now(),
    };
    this.emitTelemetry();
  }

  private emitTelemetry(): void {
    this.callbacks.onTelemetry({ ...this.telemetry, recentLogs: [...this.logs] });
  }
}

export function buildQualityOptions(levels: Level[]): QualityOption[] {
  if (!levels || levels.length === 0) return [];

  // Filter out audio-only (height === 0) for video quality dropdown unless all are 0
  const indexed = levels.map((lvl, index) => ({ lvl, index }));
  const videoOnly = indexed.filter((x) => (x.lvl.height || 0) > 0);
  const list = videoOnly.length > 0 ? videoOnly : indexed;

  // Sort highest resolution -> highest fps -> highest bitrate
  const sorted = [...list].sort((a, b) => {
    const hDiff = (b.lvl.height || 0) - (a.lvl.height || 0);
    if (hDiff !== 0) return hDiff;
    const fDiff = (b.lvl.frameRate || 0) - (a.lvl.frameRate || 0);
    if (fDiff !== 0) return fDiff;
    return (b.lvl.bitrate || 0) - (a.lvl.bitrate || 0);
  });

  const highestIndex = sorted[0]?.index ?? 0;

  return sorted.map(({ lvl, index }) => {
    const isSource =
      index === highestIndex ||
      String(lvl.attrs?.VIDEO || "").toLowerCase() === "chunked";
    return {
      index,
      label: formatLevelLabel(lvl, isSource),
      height: lvl.height || 0,
      fps: Math.round(lvl.frameRate || 0),
      bitrate: lvl.bitrate || 0,
      isSource,
    };
  });
}

function formatLevelLabel(lvl: Level, isSource: boolean): string {
  const height = lvl.height || 0;
  const fps = Math.round(lvl.frameRate || 0);
  const fpsSuffix = fps >= 45 ? String(fps) : "";
  const base = height > 0 ? `${height}p${fpsSuffix}` : lvl.name || "Audio";
  return isSource ? `${base} (Source)` : base;
}

function formatOffsetShort(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
