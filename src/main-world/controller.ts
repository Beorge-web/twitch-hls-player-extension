import { parseTwitchRoute, type TwitchRoute } from "../core/route";
import { isWorkerTimerActive } from "../core/worker-timer";
import { isFetchWorkerActive } from "../core/worker-fetch";
import {
  BRIDGE_SOURCE,
  clampCompressorSettings,
  clampSettings,
  createEmptyTelemetry,
  DEFAULT_SETTINGS,
  mergeIncomingSettings,
  type CompressorSettings,
  type ContentToMainMessage,
  type ExtensionSettings,
  type MainToContentMessage,
  type PlayerTelemetry,
} from "../core/types";
import { readFfzCompressorPreset } from "./audio-compressor";
import { HlsPlayerEngine } from "./hls-engine";
import {
  findTwitchPlayerContainer,
  NativePlayerGuard,
} from "./native-player-guard";
import { PlayerUi } from "./player-ui";
import type { TwitchInterceptor } from "./twitch-interceptor";

export class MainWorldController {
  private readonly interceptor: TwitchInterceptor;
  private readonly nativeGuard = new NativePlayerGuard();
  private readonly ui: PlayerUi;
  private readonly engine: HlsPlayerEngine;

  private settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  private hasReceivedInitialSettings = false;
  private hasLocalAudioOverride = false;
  private hasCustomizedCompressor = false;
  private currentRoute: TwitchRoute = { kind: "other", channel: null };
  private lastEmittedTelemetry: PlayerTelemetry = createEmptyTelemetry();
  private lastPathname = "";
  private activeChannel: string | null = null;
  private isCreatingClip = false;
  private sessionGen = 0;
  private mountAttemptId = 0;
  private containerWaitObserver: MutationObserver | null = null;
  private containerWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private containerWaitExhausted = false;
  private routePollTimer: ReturnType<typeof setInterval> | null = null;
  private onVisibilityChange: (() => void) | null = null;

  constructor(interceptor: TwitchInterceptor) {
    this.interceptor = interceptor;

    this.ui = new PlayerUi({
      onTogglePlayPause: () => this.engine.togglePlayPause(),
      onSnapToLive: () => this.engine.snapToLive(),
      onSeekDvr: (targetSec) => {
        void this.engine.seekToDvr(targetSec);
      },
      onSeekRelativeDvr: (deltaSec) => {
        void this.engine.seekRelativeDvr(deltaSec);
      },
      onVolumeChange: (volume, muted) => {
        this.hasLocalAudioOverride = true;
        this.engine.setAudio(volume, muted);
        this.applyLocalSettingsPatch({ volume, muted });
      },
      onLatencyChange: (targetLatencySec) => {
        this.applyLocalSettingsPatch({ targetLatencySec });
      },
      onCompressorChange: (patch: Partial<CompressorSettings>) => {
        // When enabling compressor for the first time, optionally pull FFZ values if untouched
        const base =
          patch.enabled === true && !this.hasCustomizedCompressor
            ? { ...this.settings.compressor, ...(readFfzCompressorPreset() ?? {}) }
            : this.settings.compressor;
        if (
          patch.threshold !== undefined ||
          patch.knee !== undefined ||
          patch.ratio !== undefined ||
          patch.attack !== undefined ||
          patch.release !== undefined ||
          patch.gain !== undefined
        ) {
          this.hasCustomizedCompressor = true;
        }
        const nextComp = clampCompressorSettings({ ...base, ...patch });
        this.applyLocalSettingsPatch({ compressor: nextComp });
      },
      onResetPlayer: () => {
        void this.engine.resetPlayer().then((ok) => {
          const node = this.engine.getTelemetry().node;
          this.ui.showToast(
            ok ? `Плеер сброшен (${node ?? "live"})` : "Не удалось сбросить плеер"
          );
        });
      },
      onClip: () => {
        void this.handleClipRequest();
      },
      onSelectQuality: (index, preference) => {
        this.engine.setQuality(index, preference);
        if (preference) {
          this.applyLocalSettingsPatch({ qualityPreference: preference });
        }
      },
      onToggleEngine: (enabled) => {
        this.applyLocalSettingsPatch({ enabled });
      },
      onToggleTheater: () => {
        this.nativeGuard.triggerNativeTheaterMode();
      },
      onToggleFullscreen: () => {
        this.toggleFullscreen();
      },
      isTheaterActive: () => this.nativeGuard.isTheaterModeActive(),
      onUserInteraction: () => {
        this.engine.resumeAudioContextIfNeeded();
      },
    });

    this.engine = new HlsPlayerEngine(this.interceptor, this.settings, {
      onTelemetry: (telemetry) => {
        this.lastEmittedTelemetry = telemetry;
        this.ui.updateTelemetry(telemetry);
        this.postToContent({
          source: BRIDGE_SOURCE,
          direction: "main->content",
          type: "TELEMETRY",
          payload: telemetry,
        });
      },
      onOffline: () => {
        this.teardownActiveSession(false);
        this.emitIdleTelemetry("offline", this.currentRoute.channel);
      },
      onFatalFallback: () => {
        // Restore native player gracefully if HLS bootstrap fails completely
        this.teardownActiveSession(true);
      },
      onBeforeStreamSwitch: () => {
        this.ui.captureFreezeFrame();
      },
      onPlaybackFrameReady: () => {
        this.ui.clearFreezeFrame();
      },
    });
  }

  private async handleClipRequest(): Promise<void> {
    if (this.isCreatingClip) return;
    const gen = this.sessionGen;
    this.isCreatingClip = true;
    this.ui.setClipBusy(true);
    this.ui.showToast("Создаём клип...");

    // Open target tab synchronously inside the click user-gesture when logged in
    // so Chrome's popup blocker does not block opening the Clip Editor after await.
    let preWin: Window | null = null;
    if (this.engine.hasCapturedAuth()) {
      try {
        preWin = window.open("", "_blank");
      } catch {
        preWin = null;
      }
    }

    try {
      const res = await this.engine.createClip();
      if (res.kind === "aborted" || this.sessionGen !== gen) {
        if (preWin && !preWin.closed) {
          preWin.close();
        }
        return;
      }

      if (res.kind === "ok") {
        if (preWin && !preWin.closed) {
          preWin.opener = null;
          preWin.location.replace(res.editUrl);
          this.ui.showToast("Клип создан! Открыт редактор");
          return;
        }
        const win = window.open(res.editUrl, "_blank", "noopener,noreferrer");
        if (win) {
          this.ui.showToast("Клип создан! Открыт редактор");
        } else {
          try {
            await navigator.clipboard.writeText(res.editUrl);
            this.ui.showToast("Клип создан (ссылка скопирована)");
          } catch {
            this.ui.showToast("Клип создан (разрешите всплывающие окна)");
          }
        }
        return;
      }

      if (preWin && !preWin.closed) {
        preWin.close();
      }

      if (res.kind === "unauthenticated") {
        this.ui.showToast("Войдите в Twitch, чтобы создавать клипы");
        return;
      }

      if (res.kind === "disabled") {
        this.ui.showToast("Клипы отключены на этом канале");
        return;
      }

      if (this.nativeGuard.triggerNativeClip()) return;
      this.ui.showToast(res.reason || "Не удалось создать клип");
    } catch {
      if (preWin && !preWin.closed) {
        preWin.close();
      }
      if (this.sessionGen === gen) {
        this.ui.showToast("Не удалось создать клип");
      }
    } finally {
      this.isCreatingClip = false;
      this.ui.setClipBusy(false);
    }
  }

  public start(): void {
    this.setupBridgeListener();
    this.setupRouteWatcher();
    this.exposeSafeDebugHandle();

    // Signal isolated content script to send persisted settings
    this.postToContent({
      source: BRIDGE_SOURCE,
      direction: "main->content",
      type: "READY",
    });

    // Wait for DOM ready before trying to mount into player container
    if (document.readyState === "loading") {
      document.addEventListener(
        "DOMContentLoaded",
        () => this.onRouteEvaluated(true),
        { once: true }
      );
    } else {
      this.onRouteEvaluated(true);
    }
  }

  public getTelemetry(): PlayerTelemetry {
    return this.engine.getTelemetry();
  }

  private setupBridgeListener(): void {
    window.addEventListener("message", (event: MessageEvent) => {
      if (event.source !== window) return;
      const msg = event.data as ContentToMainMessage | undefined;
      if (!msg || msg.source !== BRIDGE_SOURCE || msg.direction !== "content->main") {
        return;
      }

      if (msg.type === "SETTINGS") {
        this.onSettingsReceived(msg.payload, msg.initial === true);
      } else if (msg.type === "COMMAND") {
        this.onCommandReceived(msg.command);
      }
    });
  }

  private onSettingsReceived(raw: ExtensionSettings, isInitial: boolean): void {
    const prevEnabled = this.settings.enabled;
    const preserveLocalAudio =
      this.hasLocalAudioOverride || this.hasReceivedInitialSettings || !isInitial;
    if (isInitial) {
      this.hasReceivedInitialSettings = true;
    }

    this.settings = mergeIncomingSettings(
      this.settings,
      raw,
      preserveLocalAudio
    );
    this.engine.updateSettings(this.settings);
    this.ui.updateSettings(this.settings);

    if (prevEnabled !== this.settings.enabled) {
      this.onRouteEvaluated(true);
    }
  }

  private onCommandReceived(command: ContentToMainMessage & { type: "COMMAND" } extends { command: infer C } ? C : never): void {
    switch (command.action) {
      case "SWITCH_NODE":
        void this.engine.switchNode("popup");
        break;
      case "RESET_PLAYER":
        if (this.engine.getVideo()?.isConnected && this.engine.getTelemetry().active) {
          void this.engine.resetPlayer();
        } else if (
          this.currentRoute.kind === "live-channel" &&
          this.currentRoute.channel &&
          this.settings.enabled
        ) {
          this.containerWaitExhausted = false;
          this.onRouteEvaluated(true);
        }
        break;
      case "CLEAR_LOGS":
        this.engine.clearLogs();
        break;
      case "TOGGLE_COMPRESSOR":
        this.applyLocalSettingsPatch({
          compressor: clampCompressorSettings({
            ...this.settings.compressor,
            enabled: !this.settings.compressor.enabled,
          }),
        });
        break;
      case "SET_ENABLED":
        this.applyLocalSettingsPatch({ enabled: command.enabled });
        break;
      case "SET_QUALITY":
        this.engine.setQuality(command.index, command.preference);
        if (command.preference) {
          this.applyLocalSettingsPatch({ qualityPreference: command.preference });
        }
        break;
      case "GET_TELEMETRY":
        this.postToContent({
          source: BRIDGE_SOURCE,
          direction: "main->content",
          type: "TELEMETRY",
          payload: this.lastEmittedTelemetry,
        });
        break;
    }
  }

  private applyLocalSettingsPatch(patch: Partial<ExtensionSettings>): void {
    const prevEnabled = this.settings.enabled;
    this.settings = clampSettings({ ...this.settings, ...patch });
    this.engine.updateSettings(this.settings);
    this.ui.updateSettings(this.settings);

    this.postToContent({
      source: BRIDGE_SOURCE,
      direction: "main->content",
      type: "SAVE_SETTINGS",
      payload: patch,
    });

    if (prevEnabled !== this.settings.enabled) {
      this.onRouteEvaluated(true);
    }
  }

  private setupRouteWatcher(): void {
    const notify = () => {
      if (window.location.pathname !== this.lastPathname) {
        this.onRouteEvaluated(false);
      }
    };

    const origPushState = window.history.pushState.bind(window.history);
    const origReplaceState = window.history.replaceState.bind(window.history);

    window.history.pushState = function (...args: Parameters<History["pushState"]>) {
      const ret = origPushState(...args);
      queueMicrotask(notify);
      return ret;
    };

    window.history.replaceState = function (...args: Parameters<History["replaceState"]>) {
      const ret = origReplaceState(...args);
      queueMicrotask(notify);
      return ret;
    };

    window.addEventListener("popstate", notify);
    this.onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      this.containerWaitExhausted = false;
      if (
        this.currentRoute.kind === "live-channel" &&
        this.currentRoute.channel &&
        this.settings.enabled &&
        (!this.engine.getVideo()?.isConnected || !this.ui.getContainer()?.isConnected)
      ) {
        this.engine.logDiagnostic("Контейнер плеера отсоединён DOM → переподключение");
        this.onRouteEvaluated(true);
      }
    };
    document.addEventListener("visibilitychange", this.onVisibilityChange);

    this.routePollTimer = setInterval(() => {
      if (window.location.pathname !== this.lastPathname) {
        this.onRouteEvaluated(false);
        return;
      }
      // Recover if Twitch React remounted .video-player__container on the same pathname
      if (
        this.currentRoute.kind === "live-channel" &&
        this.currentRoute.channel &&
        this.settings.enabled &&
        this.activeChannel === this.currentRoute.channel &&
        !this.containerWaitObserver &&
        !this.containerWaitExhausted &&
        (!this.engine.getVideo()?.isConnected || !this.ui.getContainer()?.isConnected)
      ) {
        this.engine.logDiagnostic("Контейнер плеера отсоединён DOM → переподключение");
        this.onRouteEvaluated(true);
      } else if (
        this.currentRoute.kind === "live-channel" &&
        this.currentRoute.channel &&
        !this.settings.enabled &&
        this.ui.getContainer() &&
        !this.ui.getContainer()!.isConnected
      ) {
        this.onRouteEvaluated(true);
      }
    }, 500);
  }

  private onRouteEvaluated(forceReconcile: boolean): void {
    const pathname = window.location.pathname;
    const route = parseTwitchRoute(pathname, window.location.hostname);
    const routeChanged =
      pathname !== this.lastPathname ||
      route.kind !== this.currentRoute.kind ||
      route.channel !== this.currentRoute.channel;

    this.lastPathname = pathname;
    this.currentRoute = route;

    if (!routeChanged && !forceReconcile) {
      return;
    }

    if (routeChanged) {
      this.containerWaitExhausted = false;
    }

    this.cancelContainerWait();

    // Non-live routes (VODs, Clips, Directory, Home, Settings, etc.):
    // Completely disengage so Twitch's native player works 100% untouched!
    if (route.kind !== "live-channel" || !route.channel) {
      this.teardownActiveSession(false);
      this.emitIdleTelemetry("idle", null);
      return;
    }

    const channel = route.channel;

    // Engine disabled by user -> restore native player + show tiny re-enable pill
    if (!this.settings.enabled) {
      const wasActive = this.activeChannel !== null;
      this.teardownActiveSession(wasActive);
      this.emitIdleTelemetry("disabled", channel);
      this.waitForContainerAndRun(channel, (container) => {
        if (!this.settings.enabled && this.currentRoute.channel === channel) {
          this.ui.showDisabledPill(container);
        }
      });
      return;
    }

    // Already running cleanly on the exact same channel
    if (
      this.activeChannel === channel &&
      this.engine.getVideo()?.isConnected &&
      this.engine.getTelemetry().active
    ) {
      return;
    }

    // Switching to a new live channel or starting fresh
    this.teardownActiveSession(false);
    this.activeChannel = channel;

    this.waitForContainerAndRun(channel, (container) => {
      if (
        !this.settings.enabled ||
        this.currentRoute.kind !== "live-channel" ||
        this.currentRoute.channel !== channel
      ) {
        return;
      }

      this.nativeGuard.engage(container);
      const video = this.ui.mount(container, this.settings, channel);
      void this.engine.start(channel, video);
    });
  }

  private waitForContainerAndRun(
    expectedChannel: string,
    onFound: (container: HTMLElement) => void
  ): void {
    this.cancelContainerWait();
    const attemptId = ++this.mountAttemptId;

    const existing = findTwitchPlayerContainer();
    if (existing) {
      onFound(existing);
      return;
    }

    const check = () => {
      if (attemptId !== this.mountAttemptId) return;
      if (this.currentRoute.channel !== expectedChannel) {
        this.cancelContainerWait();
        return;
      }
      const found = findTwitchPlayerContainer();
      if (found) {
        this.cancelContainerWait();
        onFound(found);
      }
    };

    const targetRoot = document.body || document.documentElement;
    if (targetRoot) {
      this.containerWaitObserver = new MutationObserver(check);
      this.containerWaitObserver.observe(targetRoot, {
        childList: true,
        subtree: true,
      });
    }

    // Stop observing after 15s if page never mounts a player (e.g. banned/404 channel);
    // visibilitychange -> visible will retry if this happened while the tab was hidden.
    this.containerWaitTimer = setTimeout(() => {
      this.containerWaitExhausted = true;
      this.cancelContainerWait();
    }, 15_000);
  }

  private cancelContainerWait(): void {
    this.mountAttemptId += 1;
    if (this.containerWaitObserver) {
      this.containerWaitObserver.disconnect();
      this.containerWaitObserver = null;
    }
    if (this.containerWaitTimer !== null) {
      clearTimeout(this.containerWaitTimer);
      this.containerWaitTimer = null;
    }
  }

  private teardownActiveSession(resumeNative: boolean): void {
    this.sessionGen += 1;
    this.engine.stop();
    this.ui.unmount();
    this.nativeGuard.disengage(resumeNative);
    this.activeChannel = null;
  }

  private toggleFullscreen(): void {
    const fsTarget =
      this.ui.getContainer() ??
      findTwitchPlayerContainer() ??
      document.documentElement;

    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      fsTarget.requestFullscreen().catch(() => {});
    }
  }

  private emitIdleTelemetry(
    status: PlayerTelemetry["status"],
    channel: string | null
  ): void {
    const payload: PlayerTelemetry = {
      ...createEmptyTelemetry(channel),
      status,
      active: false,
    };
    this.lastEmittedTelemetry = payload;
    this.postToContent({
      source: BRIDGE_SOURCE,
      direction: "main->content",
      type: "TELEMETRY",
      payload,
    });
  }

  private postToContent(msg: MainToContentMessage): void {
    window.postMessage(msg, "*");
  }

  private exposeSafeDebugHandle(): void {
    // Read-only telemetry & control hook (NEVER exposes tokens, OAuth, or cookies)
    (window as unknown as Record<string, unknown>).__THP_DEBUG__ = {
      getTelemetry: () => this.engine.getTelemetry(),
      getRoute: () => ({ ...this.currentRoute }),
      getSettings: () => ({ ...this.settings }),
      switchNode: () => this.engine.switchNode("debug"),
      resetPlayer: () => this.engine.resetPlayer(),
      seekToDvr: (sec: number) => this.engine.seekToDvr(sec),
      returnToLive: () => this.engine.returnToLive(),
      toggleTheater: () => this.nativeGuard.triggerNativeTheaterMode(),
      isTheaterActive: () => this.nativeGuard.isTheaterModeActive(),
      toggleCompressor: () =>
        this.applyLocalSettingsPatch({
          compressor: clampCompressorSettings({
            ...this.settings.compressor,
            enabled: !this.settings.compressor.enabled,
          }),
        }),
      setEnabled: (enabled: boolean) => this.applyLocalSettingsPatch({ enabled }),
      setTargetLatency: (sec: number) =>
        this.applyLocalSettingsPatch({ targetLatencySec: sec }),
      isWorkerTimerActive: () => isWorkerTimerActive(),
      isTransmuxerWorkerActive: () => this.engine.isTransmuxerWorkerActive(),
      isFetchWorkerActive: () => isFetchWorkerActive() || this.engine.isWorkerMseActive(),
      isWorkerMseActive: () => this.engine.isWorkerMseActive(),
    };
  }

  public dispose(): void {
    if (this.routePollTimer !== null) {
      clearInterval(this.routePollTimer);
      this.routePollTimer = null;
    }
    if (this.onVisibilityChange) {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
      this.onVisibilityChange = null;
    }
    this.cancelContainerWait();
    this.teardownActiveSession(false);
  }
}
