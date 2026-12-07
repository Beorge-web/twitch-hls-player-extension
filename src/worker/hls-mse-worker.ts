import Hls, { Events, type ErrorData, type Level } from "hls.js";
import {
  createResilientLoaderClass,
  type LoadCompleteEvent,
  type LoadFailureEvent,
  type StallTriggerEvent,
} from "../core/resilient-hls-loader";
import {
  WorkerMediaProxy,
  type MediaSyncSnapshot,
} from "../core/worker-media-proxy";

export interface SerializedLevel {
  index: number;
  height: number;
  width: number;
  frameRate: number;
  bitrate: number;
  name: string;
  attrs: Record<string, string>;
}

export interface WorkerHlsConfigPatch {
  liveSyncDuration?: number;
  liveMaxLatencyDuration?: number;
  maxBufferLength?: number;
}

export interface WorkerInitPayload {
  masterUrl: string;
  prefetchedManifestText: string;
  isDvr: boolean;
  startPosition: number;
  liveSyncDuration?: number;
  liveMaxLatencyDuration?: number;
  maxBufferLength: number;
  maxMaxBufferLength: number;
  backBufferLength: number;
  segmentStallTimeoutMs: number;
  playlistTimeoutMs: number;
  useMainFetchProxy: boolean;
  initialSync: MediaSyncSnapshot;
}

interface PendingProxyFetch {
  resolve: (response: Response) => void;
  reject: (err: Error) => void;
}

// Intercept URL.createObjectURL(MediaSource) so hls.js's standard BufferController
// seamlessly transfers MediaSourceHandle to the main-thread <video>.srcObject!
const pendingMediaSources = new Map<string, MediaSource>();
let mediaSourceSeq = 0;
const origCreateObjectURL = self.URL.createObjectURL.bind(self.URL);
const origRevokeObjectURL = self.URL.revokeObjectURL.bind(self.URL);

self.URL.createObjectURL = ((obj: Blob | MediaSource) => {
  if (
    typeof MediaSource !== "undefined" &&
    obj instanceof MediaSource &&
    "handle" in obj
  ) {
    const token = `thp-ms-handle://${++mediaSourceSeq}`;
    pendingMediaSources.set(token, obj);
    return token;
  }
  return origCreateObjectURL(obj);
}) as typeof URL.createObjectURL;

self.URL.revokeObjectURL = ((url: string) => {
  if (typeof url === "string" && pendingMediaSources.has(url)) {
    pendingMediaSources.delete(url);
    return;
  }
  origRevokeObjectURL(url);
}) as typeof URL.revokeObjectURL;

const workerGlobal = self as unknown as {
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
};

let hls: Hls | null = null;
let mediaProxy: WorkerMediaProxy | null = null;
let stateTimer: ReturnType<typeof setInterval> | null = null;
let segmentStallTimeoutMs = 900;
let playlistTimeoutMs = 750;
let useMainFetchProxy = false;
const prefetchedManifest = new Map<string, string>();
let proxyFetchSeq = 1;
const pendingProxyFetches = new Map<number, PendingProxyFetch>();

function serializeLevels(levels: Level[]): SerializedLevel[] {
  return levels.map((lvl, index) => ({
    index,
    height: lvl.height || 0,
    width: lvl.width || 0,
    frameRate: lvl.frameRate || 0,
    bitrate: lvl.bitrate || 0,
    name: lvl.name || "",
    attrs: lvl.attrs ? { VIDEO: String(lvl.attrs.VIDEO || "") } : ({} as Record<string, string>),
  }));
}

function postStateSnapshot(): void {
  if (!hls) return;
  const playingDate = hls.playingDate;
  workerGlobal.postMessage({
    op: "state",
    latency: typeof hls.latency === "number" && Number.isFinite(hls.latency) ? hls.latency : null,
    liveSyncPosition:
      typeof hls.liveSyncPosition === "number" && Number.isFinite(hls.liveSyncPosition)
        ? hls.liveSyncPosition
        : null,
    playingDateMs: playingDate instanceof Date ? playingDate.getTime() : null,
    currentLevel: hls.currentLevel,
    nextLevel: hls.nextLevel,
    loadLevel: hls.loadLevel,
  });
}

function workerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!useMainFetchProxy) {
    return self.fetch(input, init);
  }
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const id = proxyFetchSeq++;
  const headers: Array<[string, string]> = [];
  if (init?.headers) {
    new Headers(init.headers).forEach((v, k) => headers.push([k, v]));
  }
  return new Promise<Response>((resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      if (pendingProxyFetches.delete(id)) {
        workerGlobal.postMessage({ op: "proxy-fetch-abort", id });
        reject(new DOMException("Aborted", "AbortError"));
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    pendingProxyFetches.set(id, {
      resolve: (res) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(res);
      },
      reject: (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    });

    workerGlobal.postMessage({
      op: "proxy-fetch",
      id,
      url,
      cache: init?.cache ?? "default",
      headers,
    });
  });
}

function destroyCurrent(): void {
  if (stateTimer !== null) {
    clearInterval(stateTimer);
    stateTimer = null;
  }
  for (const [, p] of pendingProxyFetches) {
    p.reject(new DOMException("Aborted", "AbortError"));
  }
  pendingProxyFetches.clear();

  if (hls) {
    try {
      hls.destroy();
    } catch {
      // ignore
    }
    hls = null;
  }
  mediaProxy = null;
  prefetchedManifest.clear();
  pendingMediaSources.clear();
}

function handleInit(payload: WorkerInitPayload): void {
  destroyCurrent();

  segmentStallTimeoutMs = payload.segmentStallTimeoutMs;
  playlistTimeoutMs = payload.playlistTimeoutMs;
  useMainFetchProxy = Boolean(payload.useMainFetchProxy);
  prefetchedManifest.set(payload.masterUrl, payload.prefetchedManifestText);

  const proxy = new WorkerMediaProxy({
    onAttachSourceToken: (token) => {
      const ms = pendingMediaSources.get(token);
      if (!ms) return null;
      const handle = (ms as unknown as { handle?: Transferable }).handle;
      if (handle) {
        workerGlobal.postMessage({ op: "attach-handle", handle }, [handle]);
      }
      return ms;
    },
    onDetachSource: () => {
      workerGlobal.postMessage({ op: "detach-handle" });
    },
    onSeek: (targetTime) => {
      workerGlobal.postMessage({ op: "seek", time: targetTime });
    },
    onPlay: () => {
      workerGlobal.postMessage({ op: "play" });
    },
    onSetPlaybackRate: (rate) => {
      workerGlobal.postMessage({ op: "set-rate", rate });
    },
  });
  proxy.applyMainSync(payload.initialSync);
  mediaProxy = proxy;

  const ResilientLoaderClass = createResilientLoaderClass({
    getSegmentStallTimeoutMs: () => segmentStallTimeoutMs,
    getPlaylistTimeoutMs: () => playlistTimeoutMs,
    maxHedgedAttempts: 3,
    segmentHardTimeoutMs: 5000,
    playlistHardTimeoutMs: 3500,
    fetchFn: workerFetch,
    shouldUseWorkerFetch: () => false,
    consumePrefetchedManifest: (url) => {
      const cached = prefetchedManifest.get(url);
      if (cached !== undefined) {
        prefetchedManifest.delete(url);
        return cached;
      }
      return null;
    },
    onStallTrigger: (event: StallTriggerEvent) => {
      workerGlobal.postMessage({ op: "loader-stall", event });
    },
    onLoadComplete: (event: LoadCompleteEvent) => {
      workerGlobal.postMessage({ op: "loader-complete", event });
    },
    onLoadFailure: (event: LoadFailureEvent) => {
      workerGlobal.postMessage({ op: "loader-failure", event });
    },
  });

  const instance = new Hls({
    loader: ResilientLoaderClass,
    // Already running inside a Dedicated Web Worker — transmux directly in this worker!
    enableWorker: false,
    preferManagedMediaSource: false,
    lowLatencyMode: false,
    startPosition: payload.startPosition,
    liveSyncDuration: payload.isDvr ? undefined : payload.liveSyncDuration,
    liveMaxLatencyDuration: payload.isDvr ? undefined : payload.liveMaxLatencyDuration,
    maxLiveSyncPlaybackRate: 1.0,
    liveDurationInfinity: !payload.isDvr,
    maxBufferLength: payload.maxBufferLength,
    maxMaxBufferLength: payload.maxMaxBufferLength,
    backBufferLength: payload.backBufferLength,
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

  hls = instance;

  instance.on(Events.BUFFER_APPENDING, () => {
    if (hls !== instance) return;
    workerGlobal.postMessage({ op: "buffer-activity" });
  });

  instance.on(Events.BUFFER_APPENDED, () => {
    if (hls !== instance) return;
    workerGlobal.postMessage({ op: "buffer-activity" });
    postStateSnapshot();
  });

  instance.on(Events.MANIFEST_PARSED, () => {
    if (hls !== instance) return;
    workerGlobal.postMessage({
      op: "manifest-parsed",
      levels: serializeLevels(instance.levels),
    });
    postStateSnapshot();
  });

  instance.on(Events.LEVEL_SWITCHED, (_ev, data) => {
    if (hls !== instance) return;
    workerGlobal.postMessage({ op: "level-switched", level: data.level });
    postStateSnapshot();
  });

  instance.on(Events.ERROR, (_ev, data: ErrorData) => {
    if (hls !== instance || !data.fatal) return;
    workerGlobal.postMessage({
      op: "fatal-error",
      type: data.type,
      details: data.details,
    });
  });

  instance.on(Events.MEDIA_ATTACHED, () => {
    if (hls !== instance) return;
    instance.loadSource(payload.masterUrl);
    workerGlobal.postMessage({ op: "media-attached" });
  });

  instance.attachMedia(proxy as unknown as HTMLMediaElement);

  stateTimer = setInterval(postStateSnapshot, 300);
}

workerGlobal.onmessage = (ev: MessageEvent<unknown>) => {
  const m = ev.data as Record<string, unknown> | null;
  if (!m || typeof m.op !== "string") return;

  switch (m.op) {
    case "init":
      handleInit(m.payload as WorkerInitPayload);
      break;
    case "sync":
      mediaProxy?.applyMainSync(m.snapshot as MediaSyncSnapshot);
      break;
    case "media-event":
      if (typeof m.type === "string") {
        mediaProxy?.dispatchSyntheticEvent(m.type);
      }
      break;
    case "set-level":
      if (hls) {
        if (typeof m.currentLevel === "number") hls.currentLevel = m.currentLevel;
        if (typeof m.nextLevel === "number") hls.nextLevel = m.nextLevel;
        if (typeof m.loadLevel === "number") hls.loadLevel = m.loadLevel;
      }
      break;
    case "start-load":
      hls?.startLoad(typeof m.startPosition === "number" ? m.startPosition : -1);
      break;
    case "recover-media-error":
      hls?.recoverMediaError();
      break;
    case "update-config":
      if (hls && m.patch && typeof m.patch === "object") {
        const p = m.patch as WorkerHlsConfigPatch;
        if (typeof p.liveSyncDuration === "number") {
          hls.config.liveSyncDuration = p.liveSyncDuration;
        }
        if (typeof p.liveMaxLatencyDuration === "number") {
          hls.config.liveMaxLatencyDuration = p.liveMaxLatencyDuration;
        }
        if (typeof p.maxBufferLength === "number") {
          hls.config.maxBufferLength = p.maxBufferLength;
        }
      }
      break;
    case "update-loader-timeouts":
      if (typeof m.segmentStallTimeoutMs === "number") {
        segmentStallTimeoutMs = m.segmentStallTimeoutMs;
      }
      if (typeof m.playlistTimeoutMs === "number") {
        playlistTimeoutMs = m.playlistTimeoutMs;
      }
      break;
    case "set-fetch-proxy":
      useMainFetchProxy = Boolean(m.enabled);
      break;
    case "proxy-fetch-result": {
      const id = m.id as number;
      const entry = pendingProxyFetches.get(id);
      if (!entry) break;
      pendingProxyFetches.delete(id);
      if (m.error) {
        entry.reject(new Error(String(m.error)));
      } else {
        const hdrs = new Headers();
        if (Array.isArray(m.headers)) {
          for (const pair of m.headers as Array<[string, string]>) {
            try {
              hdrs.set(pair[0], pair[1]);
            } catch {
              // ignore
            }
          }
        }
        const body = m.body as ArrayBuffer;
        const res = new Response(body, {
          status: (m.status as number) || 200,
          statusText: (m.statusText as string) || "",
          headers: hdrs,
        });
        entry.resolve(res);
      }
      break;
    }
    case "destroy":
      destroyCurrent();
      break;
  }
};
