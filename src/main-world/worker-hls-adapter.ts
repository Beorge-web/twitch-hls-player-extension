import workerMseCode from "virtual:thp-hls-mse-worker";
import type { ErrorTypes, Level } from "hls.js";
import type {
  LoadCompleteEvent,
  LoadFailureEvent,
  StallTriggerEvent,
} from "../core/resilient-hls-loader";
import type { MediaSyncSnapshot } from "../core/worker-media-proxy";
import { workerClearInterval, workerSetInterval } from "../core/worker-timer";
import type {
  SerializedLevel,
  WorkerHlsConfigPatch,
  WorkerInitPayload,
} from "../worker/hls-mse-worker";

export interface WorkerHlsAdapterCallbacks {
  getTransportFetch: () => typeof fetch;
  hasTestFetchHook: () => boolean;
  onManifestParsed: (levels: Level[]) => void;
  onLevelSwitched: (level: number) => void;
  onBufferActivity: () => void;
  onFatalError: (type: ErrorTypes, details: string) => void;
  onLoaderStall: (event: StallTriggerEvent) => void;
  onLoaderComplete: (event: LoadCompleteEvent) => void;
  onLoaderFailure: (event: LoadFailureEvent) => void;
  onPlayRequest: () => void;
  onWorkerCrash: () => void;
}

export function isWorkerMseSupported(): boolean {
  if (typeof window === "undefined") return false;
  if (
    typeof MediaSource === "undefined" ||
    !(MediaSource as unknown as { canConstructInDedicatedWorker?: boolean })
      .canConstructInDedicatedWorker
  ) {
    return false;
  }
  if (
    typeof Worker !== "function" ||
    typeof Blob !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }
  return typeof workerMseCode === "string" && workerMseCode.length > 100;
}

function captureVideoSync(video: HTMLVideoElement): MediaSyncSnapshot {
  return {
    currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    paused: video.paused,
    playbackRate:
      Number.isFinite(video.playbackRate) && video.playbackRate > 0
        ? video.playbackRate
        : 1.0,
    readyState: video.readyState,
    seeking: video.seeking,
    ended: video.ended,
    errorCode: video.error ? video.error.code : null,
    errorMessage: video.error ? video.error.message || "" : null,
    width: video.videoWidth || 1920,
    height: video.videoHeight || 1080,
  };
}

function hydrateLevels(list: SerializedLevel[]): Level[] {
  return list.map(
    (s) =>
      ({
        height: s.height,
        width: s.width,
        frameRate: s.frameRate,
        bitrate: s.bitrate,
        name: s.name,
        attrs: s.attrs,
      }) as unknown as Level
  );
}

/**
 * Main-thread bridge to our Dedicated Web Worker HLS + MediaSourceHandle engine.
 *
 * The Worker owns `new MediaSource()`, all `SourceBuffer.appendBuffer()` calls,
 * playlist polling, ResilientHlsLoader (stall watchdog + parallel hedged retries),
 * and MPEG-TS -> fMP4 transmuxing, feeding `<video>` directly via `video.srcObject = handle`.
 *
 * Even if Chrome/Windows EcoQoS freezes the main thread for 5-60 seconds while the user
 * scrolls another heavy tab (e.g. X.com), audio & video playback continue uninterrupted!
 */
export class WorkerHlsAdapter {
  public levels: Level[] = [];
  public currentLevel = -1;
  public nextLevel = -1;
  public loadLevel = -1;
  public latency: number | null = null;
  public liveSyncPosition: number | null = null;
  public playingDate: Date | null = null;

  private readonly video: HTMLVideoElement;
  private readonly callbacks: WorkerHlsAdapterCallbacks;
  private worker: Worker | null = null;
  private workerBlobUrl: string | null = null;
  private syncTimer: number | null = null;
  private videoOffs: Array<() => void> = [];
  private proxyFetchAborts = new Map<number, AbortController>();
  private lastFetchProxyFlag = false;
  private destroyed = false;

  constructor(
    video: HTMLVideoElement,
    initPayload: Omit<WorkerInitPayload, "initialSync" | "useMainFetchProxy">,
    callbacks: WorkerHlsAdapterCallbacks
  ) {
    this.video = video;
    this.callbacks = callbacks;

    const blob = new Blob([workerMseCode], { type: "application/javascript" });
    this.workerBlobUrl = URL.createObjectURL(blob);
    const worker = new Worker(this.workerBlobUrl);
    this.worker = worker;

    try {
      URL.revokeObjectURL(this.workerBlobUrl);
      this.workerBlobUrl = null;
    } catch {
      // ignore
    }

    worker.onmessage = (ev: MessageEvent<unknown>) => {
      if (this.destroyed) return;
      this.handleWorkerMessage(ev.data as Record<string, unknown> | null);
    };

    worker.onerror = () => {
      if (this.destroyed) return;
      this.destroy();
      this.callbacks.onWorkerCrash();
    };

    this.bindVideoSyncListeners();

    this.lastFetchProxyFlag = this.callbacks.hasTestFetchHook();
    const fullPayload: WorkerInitPayload = {
      ...initPayload,
      useMainFetchProxy: this.lastFetchProxyFlag,
      initialSync: captureVideoSync(this.video),
    };
    worker.postMessage({ op: "init", payload: fullPayload });

    this.syncTimer = workerSetInterval(() => {
      if (this.destroyed || !this.worker) return;
      this.pushSyncNow();
      const nextProxyFlag = this.callbacks.hasTestFetchHook();
      if (nextProxyFlag !== this.lastFetchProxyFlag) {
        this.lastFetchProxyFlag = nextProxyFlag;
        this.worker.postMessage({ op: "set-fetch-proxy", enabled: nextProxyFlag });
      }
    }, 250);
  }

  public isActive(): boolean {
    return !this.destroyed && this.worker !== null;
  }

  public setLevels(patch: {
    currentLevel?: number;
    nextLevel?: number;
    loadLevel?: number;
  }): void {
    if (typeof patch.currentLevel === "number") this.currentLevel = patch.currentLevel;
    if (typeof patch.nextLevel === "number") this.nextLevel = patch.nextLevel;
    if (typeof patch.loadLevel === "number") this.loadLevel = patch.loadLevel;
    this.worker?.postMessage({ op: "set-level", ...patch });
  }

  public startLoad(startPosition = -1): void {
    this.pushSyncNow();
    this.worker?.postMessage({ op: "start-load", startPosition });
  }

  public recoverMediaError(): void {
    this.worker?.postMessage({ op: "recover-media-error" });
  }

  public updateConfig(patch: WorkerHlsConfigPatch): void {
    this.worker?.postMessage({ op: "update-config", patch });
  }

  public updateLoaderTimeouts(
    segmentStallTimeoutMs: number,
    playlistTimeoutMs: number
  ): void {
    this.worker?.postMessage({
      op: "update-loader-timeouts",
      segmentStallTimeoutMs,
      playlistTimeoutMs,
    });
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.syncTimer !== null) {
      workerClearInterval(this.syncTimer);
      this.syncTimer = null;
    }

    for (const off of this.videoOffs) {
      off();
    }
    this.videoOffs = [];

    for (const [, ac] of this.proxyFetchAborts) {
      try {
        ac.abort();
      } catch {
        // ignore
      }
    }
    this.proxyFetchAborts.clear();

    if (this.worker) {
      try {
        this.worker.postMessage({ op: "destroy" });
      } catch {
        // ignore
      }
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }

    try {
      if (this.video.srcObject) {
        this.video.srcObject = null;
      }
    } catch {
      // ignore
    }
  }

  private pushSyncNow(): void {
    if (this.destroyed || !this.worker) return;
    this.worker.postMessage({
      op: "sync",
      snapshot: captureVideoSync(this.video),
    });
  }

  private bindVideoSyncListeners(): void {
    const syncAndForward = (type: string) => () => {
      if (this.destroyed || !this.worker) return;
      this.pushSyncNow();
      this.worker.postMessage({ op: "media-event", type });
    };

    const forwardedEvents = [
      "play",
      "playing",
      "pause",
      "waiting",
      "seeking",
      "seeked",
      "ratechange",
      "ended",
      "error",
      "emptied",
      "loadedmetadata",
    ] as const;

    for (const evName of forwardedEvents) {
      const fn = syncAndForward(evName);
      this.video.addEventListener(evName, fn);
      this.videoOffs.push(() => this.video.removeEventListener(evName, fn));
    }
  }

  private handleWorkerMessage(m: Record<string, unknown> | null): void {
    if (!m || typeof m.op !== "string") return;

    switch (m.op) {
      case "attach-handle": {
        const handle = m.handle as MediaProvider | null;
        try {
          this.video.removeAttribute("src");
          this.video.srcObject = handle;
        } catch {
          // ignore
        }
        break;
      }
      case "detach-handle": {
        try {
          this.video.srcObject = null;
        } catch {
          // ignore
        }
        break;
      }
      case "seek": {
        const t = m.time;
        if (typeof t === "number" && Number.isFinite(t) && t >= 0) {
          try {
            this.video.currentTime = t;
          } catch {
            // ignore
          }
        }
        break;
      }
      case "play": {
        this.callbacks.onPlayRequest();
        break;
      }
      case "set-rate": {
        const r = m.rate;
        if (typeof r === "number" && Number.isFinite(r) && r > 0) {
          this.video.playbackRate = r;
        }
        break;
      }
      case "state": {
        this.latency = typeof m.latency === "number" ? m.latency : null;
        this.liveSyncPosition =
          typeof m.liveSyncPosition === "number" ? m.liveSyncPosition : null;
        this.playingDate =
          typeof m.playingDateMs === "number" ? new Date(m.playingDateMs) : null;
        if (typeof m.currentLevel === "number") this.currentLevel = m.currentLevel;
        if (typeof m.nextLevel === "number") this.nextLevel = m.nextLevel;
        if (typeof m.loadLevel === "number") this.loadLevel = m.loadLevel;
        break;
      }
      case "buffer-activity": {
        this.callbacks.onBufferActivity();
        break;
      }
      case "manifest-parsed": {
        const serialized = Array.isArray(m.levels) ? (m.levels as SerializedLevel[]) : [];
        this.levels = hydrateLevels(serialized);
        this.callbacks.onManifestParsed(this.levels);
        break;
      }
      case "level-switched": {
        if (typeof m.level === "number") {
          this.currentLevel = m.level;
          this.callbacks.onLevelSwitched(m.level);
        }
        break;
      }
      case "fatal-error": {
        this.callbacks.onFatalError(
          m.type as ErrorTypes,
          typeof m.details === "string" ? m.details : "unknown"
        );
        break;
      }
      case "loader-stall": {
        this.callbacks.onLoaderStall(m.event as StallTriggerEvent);
        break;
      }
      case "loader-complete": {
        this.callbacks.onLoaderComplete(m.event as LoadCompleteEvent);
        break;
      }
      case "loader-failure": {
        this.callbacks.onLoaderFailure(m.event as LoadFailureEvent);
        break;
      }
      case "proxy-fetch": {
        void this.handleProxyFetch(m);
        break;
      }
      case "proxy-fetch-abort": {
        const id = m.id as number;
        const ac = this.proxyFetchAborts.get(id);
        if (ac) {
          this.proxyFetchAborts.delete(id);
          try {
            ac.abort();
          } catch {
            // ignore
          }
        }
        break;
      }
    }
  }

  private async handleProxyFetch(m: Record<string, unknown>): Promise<void> {
    const id = m.id as number;
    const url = String(m.url || "");
    const cache = (m.cache as RequestCache) || "default";
    const reqHeaders = Array.isArray(m.headers) ? (m.headers as Array<[string, string]>) : [];
    const ac = new AbortController();
    this.proxyFetchAborts.set(id, ac);

    try {
      const headers = new Headers();
      for (const [k, v] of reqHeaders) {
        try {
          headers.set(k, v);
        } catch {
          // ignore
        }
      }
      const res = await this.callbacks.getTransportFetch()(url, {
        method: "GET",
        headers,
        mode: "cors",
        credentials: "omit",
        cache,
        signal: ac.signal,
      });
      const buf = await res.arrayBuffer();
      const respHeaders: Array<[string, string]> = [];
      res.headers.forEach((v, k) => respHeaders.push([k, v]));
      if (this.destroyed || !this.worker || ac.signal.aborted) return;
      this.worker.postMessage(
        {
          op: "proxy-fetch-result",
          id,
          status: res.status,
          statusText: res.statusText,
          headers: respHeaders,
          body: buf,
        },
        [buf]
      );
    } catch (err) {
      if (this.destroyed || !this.worker || ac.signal.aborted) return;
      this.worker.postMessage({
        op: "proxy-fetch-result",
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.proxyFetchAborts.delete(id);
    }
  }
}
