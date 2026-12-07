import type {
  HlsConfig,
  Loader,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderContext,
  LoaderStats,
} from "hls.js";
import { workerClearTimeout, workerSetTimeout } from "./worker-timer";
import {
  getDefaultWorkerFetchTransport,
  type WorkerFetchTransport,
} from "./worker-fetch";

export type ResourceKind = "playlist" | "segment" | "other";

export interface StallTriggerEvent {
  kind: ResourceKind;
  url: string;
  attemptIndex: number;
  bytesSoFar: number;
  elapsedMs: number;
  phase: "ttfb" | "stream";
}

export interface LoadCompleteEvent {
  kind: ResourceKind;
  url: string;
  durationMs: number;
  bytes: number;
  winnerAttempt: number;
  hedgedWin: boolean;
  stallTriggersForLoad: number;
}

export interface LoadFailureEvent {
  kind: ResourceKind;
  url: string;
  code: number;
  reason: string;
  timedOut: boolean;
}

export interface ResilientLoaderRuntimeOptions {
  /** Dynamic getter for segment byte-level stall watchdog threshold (ms, default 900) */
  getSegmentStallTimeoutMs: () => number;
  /** Dynamic getter for playlist stall/hedge timeout (ms, default 750) */
  getPlaylistTimeoutMs: () => number;
  /** Maximum parallel/hedged attempts per resource (default 3) */
  maxHedgedAttempts?: number;
  /** Hard ceiling timeout for segment loads (ms, default 5000) */
  segmentHardTimeoutMs?: number;
  /** Hard ceiling timeout for playlist loads (ms, default 3500) */
  playlistHardTimeoutMs?: number;
  /** Custom fetch implementation (defaults to globalThis.fetch; injectable for tests/chaos) */
  fetchFn?: typeof fetch;
  /** Optional dynamic predicate enabling Dedicated Worker fetch offloading when true */
  shouldUseWorkerFetch?: () => boolean;
  /** Optional custom WorkerFetchTransport instance (defaults to shared singleton) */
  workerFetchTransport?: WorkerFetchTransport;
  /** Optional pre-fetched manifest cache to avoid duplicate usher round-trip on node switch */
  consumePrefetchedManifest?: (url: string) => string | null;
  /** Telemetry callbacks */
  onStallTrigger?: (event: StallTriggerEvent) => void;
  onLoadComplete?: (event: LoadCompleteEvent) => void;
  onLoadFailure?: (event: LoadFailureEvent) => void;
  /** Monotonic clock (defaults to performance.now) */
  now?: () => number;
}

interface AttemptHandle {
  index: number;
  controller: AbortController;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
  watchdogTimer: number | null;
  stalled: boolean;
  aborted: boolean;
  finished: boolean;
  startedAt: number;
  firstByteAt: number;
  lastChunkAt: number;
  loadedBytes: number;
  chunkCount: number;
  abort: () => void;
}

const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 410]);

function createFreshStats(): LoaderStats {
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: 0, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

export function classifyResource(context: LoaderContext): ResourceKind {
  const type = String(context.type || "").toLowerCase();
  if (
    type === "manifest" ||
    type === "level" ||
    type === "audiotrack" ||
    type === "subtitletrack" ||
    context.responseType === "text" ||
    /\.m3u8(\?|$)/i.test(context.url)
  ) {
    return "playlist";
  }
  if (
    type === "media-fragment" ||
    context.responseType === "arraybuffer" ||
    /\.(ts|m4s|mp4|aac|cmf[av])(\?|$)/i.test(context.url)
  ) {
    return "segment";
  }
  return "other";
}

function concatUint8Arrays(chunks: Uint8Array[], totalBytes: number): ArrayBuffer {
  if (chunks.length === 0) {
    return new ArrayBuffer(0);
  }
  if (chunks.length === 1) {
    const single = chunks[0];
    if (single.byteOffset === 0 && single.byteLength === single.buffer.byteLength) {
      return single.buffer as ArrayBuffer;
    }
    return single.slice().buffer as ArrayBuffer;
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Custom hls.js Loader featuring:
 * 1. Byte-level ReadableStream stall-watchdog on every segment (~900ms silence -> parallel hedged retry)
 * 2. Aggressive playlist stall/hedge watchdog (~750ms -> parallel hedged retry)
 * 3. First-complete winner takes all; stalled/losing requests are aborted immediately
 * 4. Zero timer leaks and strict cancellation on abort()/destroy()
 */
export class ResilientHlsLoader implements Loader<LoaderContext> {
  public context: LoaderContext | null = null;
  public stats: LoaderStats = createFreshStats();

  private readonly runtime: ResilientLoaderRuntimeOptions;
  private readonly now: () => number;
  private callbacks: LoaderCallbacks<LoaderContext> | null = null;
  private activeAttempts = new Set<AttemptHandle>();
  private abortWorkerLoad: (() => void) | null = null;
  private hardTimeoutTimer: number | null = null;
  private settled = false;
  private winningHeaders: Headers | null = null;

  constructor(_hlsConfig: HlsConfig, runtime: ResilientLoaderRuntimeOptions) {
    this.runtime = runtime;
    this.now = runtime.now ?? (() => performance.now());
  }

  public getResponseHeader(name: string): string | null {
    return this.winningHeaders?.get(name) ?? null;
  }

  public getCacheAge(): number | null {
    const age = this.winningHeaders?.get("age");
    if (!age) return null;
    const parsed = Number.parseFloat(age);
    return Number.isFinite(parsed) ? parsed : null;
  }

  public load(
    context: LoaderContext,
    config: LoaderConfiguration,
    callbacks: LoaderCallbacks<LoaderContext>
  ): void {
    // Clean up any prior load if loader instance is reused by hls.js
    if (!this.settled && (this.activeAttempts.size > 0 || this.abortWorkerLoad !== null)) {
      this.cleanupAll();
    }

    this.context = context;
    this.callbacks = callbacks;
    this.stats = createFreshStats();
    this.winningHeaders = null;
    this.settled = false;

    const loadStart = this.now();
    this.stats.loading.start = loadStart;

    const kind = classifyResource(context);

    // Check pre-fetched master manifest cache (avoids duplicate usher fetch on node switch)
    if (kind === "playlist" && this.runtime.consumePrefetchedManifest) {
      const cached = this.runtime.consumePrefetchedManifest(context.url);
      if (cached !== null) {
        const bytes = new TextEncoder().encode(cached).byteLength;
        queueMicrotask(() => {
          if (this.settled || this.stats.aborted) return;
          this.settled = true;
          const finishNow = this.now();
          this.stats.loading.first = finishNow;
          this.stats.loading.end = finishNow;
          this.stats.loaded = bytes;
          this.stats.total = bytes;
          this.stats.chunkCount = 1;
          this.runtime.onLoadComplete?.({
            kind,
            url: context.url,
            durationMs: Math.max(0, finishNow - loadStart),
            bytes,
            winnerAttempt: 0,
            hedgedWin: false,
            stallTriggersForLoad: 0,
          });
          callbacks.onSuccess(
            { url: context.url, data: cached },
            this.stats,
            context,
            null
          );
        });
        return;
      }
    }

    const isPlaylist = kind === "playlist";
    const stallTimeoutMs = Math.max(
      100,
      isPlaylist
        ? this.runtime.getPlaylistTimeoutMs()
        : this.runtime.getSegmentStallTimeoutMs()
    );
    const maxAttempts = Math.max(1, this.runtime.maxHedgedAttempts ?? 3);

    const policyMaxLoad = config?.loadPolicy?.maxLoadTimeMs;
    const defaultHardTimeout = isPlaylist
      ? (this.runtime.playlistHardTimeoutMs ?? 3500)
      : (this.runtime.segmentHardTimeoutMs ?? 5000);
    const minHardForStall = stallTimeoutMs * 2 + 1000;
    const hardTimeoutMs =
      typeof policyMaxLoad === "number" && Number.isFinite(policyMaxLoad) && policyMaxLoad > 0
        ? Math.max(minHardForStall, Math.min(defaultHardTimeout, Math.max(stallTimeoutMs * 2 + 500, policyMaxLoad)))
        : Math.max(minHardForStall, defaultHardTimeout);

    let launchedCount = 0;
    let stallTriggersForLoad = 0;
    let lastError: { code: number; text: string; response: Response | null } = {
      code: 0,
      text: "Network error",
      response: null,
    };

    const finishError = (code: number, text: string, networkDetails: Response | null) => {
      if (this.settled) return;
      this.settled = true;
      this.cleanupAll();
      this.runtime.onLoadFailure?.({
        kind,
        url: context.url,
        code,
        reason: text,
        timedOut: false,
      });
      callbacks.onError({ code, text }, context, networkDetails, this.stats);
    };

    const finishTimeout = (elapsedHardMs = hardTimeoutMs) => {
      if (this.settled) return;
      this.settled = true;
      this.cleanupAll();
      this.runtime.onLoadFailure?.({
        kind,
        url: context.url,
        code: 0,
        reason: `Hard timeout after ${elapsedHardMs}ms`,
        timedOut: true,
      });
      callbacks.onTimeout(this.stats, context, null);
    };

    const startMainThreadLoad = () => {
      if (this.settled) return;
      this.hardTimeoutTimer = workerSetTimeout(() => finishTimeout(hardTimeoutMs), hardTimeoutMs);
      launchAttempt();
    };

    const getFetch = (): typeof fetch => {
      if (this.runtime.fetchFn) return this.runtime.fetchFn;
      return globalThis.fetch.bind(globalThis);
    };

    const launchAttempt = () => {
      if (this.settled || launchedCount >= maxAttempts) return;

      const attemptIndex = launchedCount++;
      const controller = new AbortController();
      const attemptStart = this.now();

      const attempt: AttemptHandle = {
        index: attemptIndex,
        controller,
        reader: null,
        watchdogTimer: null,
        stalled: false,
        aborted: false,
        finished: false,
        startedAt: attemptStart,
        firstByteAt: 0,
        lastChunkAt: attemptStart,
        loadedBytes: 0,
        chunkCount: 0,
        abort: () => {
          if (attempt.aborted) return;
          attempt.aborted = true;
          if (attempt.watchdogTimer !== null) {
            workerClearTimeout(attempt.watchdogTimer);
            attempt.watchdogTimer = null;
          }
          if (attempt.reader) {
            const r = attempt.reader;
            attempt.reader = null;
            r.cancel().catch(() => {});
          }
          try {
            attempt.controller.abort();
          } catch {
            // ignore
          }
        },
      };

      this.activeAttempts.add(attempt);

      const armWatchdog = (phase: "ttfb" | "stream") => {
        if (attempt.watchdogTimer !== null) {
          workerClearTimeout(attempt.watchdogTimer);
          attempt.watchdogTimer = null;
        }
        if (this.settled || attempt.aborted || attempt.finished) return;

        attempt.watchdogTimer = workerSetTimeout(() => {
          attempt.watchdogTimer = null;
          if (this.settled || attempt.aborted || attempt.finished) return;

          attempt.stalled = true;
          stallTriggersForLoad += 1;

          this.runtime.onStallTrigger?.({
            kind,
            url: context.url,
            attemptIndex,
            bytesSoFar: attempt.loadedBytes,
            elapsedMs: Math.round(this.now() - attempt.lastChunkAt),
            phase,
          });

          // Launch a parallel hedged retry immediately!
          if (launchedCount < maxAttempts) {
            // If we already have >=2 stalled attempts, abort the oldest stalled one to free socket slots
            const stalledList = Array.from(this.activeAttempts).filter(
              (a) => a.stalled && !a.aborted && !a.finished
            );
            if (stalledList.length >= 2) {
              stalledList[0].abort();
              this.activeAttempts.delete(stalledList[0]);
            }
            launchAttempt();
          } else {
            // No more hedged attempts left — keep waiting until hardTimeoutMs or another attempt finishes
            // Re-arm once in case this attempt stays stuck forever so we don't spin
          }
        }, stallTimeoutMs);
      };

      const handleAttemptFailure = (code: number, text: string, response: Response | null) => {
        if (attempt.watchdogTimer !== null) {
          workerClearTimeout(attempt.watchdogTimer);
          attempt.watchdogTimer = null;
        }
        attempt.finished = true;
        this.activeAttempts.delete(attempt);

        if (this.settled || attempt.aborted) return;

        lastError = { code, text, response };

        // Fast-fail on definitive HTTP 4xx (e.g. 404 expired segment / 403 forbidden)
        if (NON_RETRYABLE_STATUSES.has(code)) {
          finishError(code, text, response);
          return;
        }

        // Launch replacement attempt immediately if budget remains
        if (launchedCount < maxAttempts) {
          launchAttempt();
          return;
        }

        // If no attempts remain active (even if an earlier stalled attempt was evicted), fail now
        if (this.activeAttempts.size === 0) {
          finishError(lastError.code, lastError.text, lastError.response);
        }
      };

      const run = async () => {
        const headers = new Headers(context.headers);
        if (
          typeof context.rangeStart === "number" &&
          typeof context.rangeEnd === "number" &&
          context.rangeEnd > context.rangeStart
        ) {
          headers.set("Range", `bytes=${context.rangeStart}-${context.rangeEnd - 1}`);
        }

        const fetchInit: RequestInit = {
          method: "GET",
          headers,
          mode: "cors",
          credentials: "omit",
          cache: attemptIndex > 0 ? "no-store" : "default",
          signal: controller.signal,
        };

        armWatchdog("ttfb");

        let response: Response;
        try {
          response = await getFetch()(context.url, fetchInit);
        } catch (err) {
          if (this.settled || attempt.aborted) return;
          const message = err instanceof Error ? err.message : String(err);
          handleAttemptFailure(0, message || "Fetch failed", null);
          return;
        }

        if (this.settled || attempt.aborted) {
          response.body?.cancel().catch(() => {});
          return;
        }

        if (!response.ok) {
          response.body?.cancel().catch(() => {});
          handleAttemptFailure(
            response.status,
            response.statusText || `HTTP ${response.status}`,
            response
          );
          return;
        }

        attempt.firstByteAt = this.now();
        attempt.lastChunkAt = attempt.firstByteAt;

        const contentEncoding = response.headers.get("content-encoding");
        const contentLengthHeader = response.headers.get("content-length");
        const expectedLength = contentLengthHeader
          ? Number.parseInt(contentLengthHeader, 10)
          : 0;
        const hasExpectedLength =
          !contentEncoding && Number.isFinite(expectedLength) && expectedLength > 0;

        let finalData: ArrayBuffer | string;
        let finalByteLength = 0;

        if (response.body && typeof response.body.getReader === "function") {
          const reader = response.body.getReader();
          attempt.reader = reader;
          const chunks: Uint8Array[] = [];

          try {
            while (true) {
              armWatchdog("stream");
              const { done, value } = await reader.read();

              if (this.settled || attempt.aborted) {
                reader.cancel().catch(() => {});
                return;
              }

              if (done) {
                break;
              }

              if (value && value.byteLength > 0) {
                attempt.lastChunkAt = this.now();
                chunks.push(value);
                attempt.loadedBytes += value.byteLength;
                attempt.chunkCount += 1;

                if (attempt.loadedBytes > this.stats.loaded) {
                  this.stats.loaded = attempt.loadedBytes;
                  this.stats.total = hasExpectedLength
                    ? expectedLength
                    : attempt.loadedBytes;
                }
              }
            }
          } catch (err) {
            if (this.settled || attempt.aborted) return;
            const message = err instanceof Error ? err.message : String(err);
            handleAttemptFailure(0, message || "Stream read error", response);
            return;
          } finally {
            attempt.reader = null;
          }

          if (attempt.watchdogTimer !== null) {
            workerClearTimeout(attempt.watchdogTimer);
            attempt.watchdogTimer = null;
          }

          if (this.settled || attempt.aborted) return;

          // Guard against premature EOF / truncated transfer
          if (hasExpectedLength && attempt.loadedBytes < expectedLength) {
            handleAttemptFailure(
              0,
              `Truncated response (${attempt.loadedBytes}/${expectedLength} bytes)`,
              response
            );
            return;
          }

          finalByteLength = attempt.loadedBytes;
          const buffer = concatUint8Arrays(chunks, finalByteLength);

          if (context.responseType === "text") {
            finalData = new TextDecoder("utf-8").decode(buffer);
          } else {
            finalData = buffer;
          }
        } else {
          // Fallback for environments where response.body is unavailable
          armWatchdog("stream");
          try {
            if (context.responseType === "text") {
              const text = await response.text();
              finalData = text;
              finalByteLength = new TextEncoder().encode(text).byteLength;
            } else {
              const buf = await response.arrayBuffer();
              finalData = buf;
              finalByteLength = buf.byteLength;
            }
            attempt.loadedBytes = finalByteLength;
            attempt.chunkCount = 1;
          } catch (err) {
            if (this.settled || attempt.aborted) return;
            const message = err instanceof Error ? err.message : String(err);
            handleAttemptFailure(0, message || "Body read error", response);
            return;
          }
        }

        if (this.settled || attempt.aborted) return;

        // WINNER! Settle immediately and cancel all slower/stalled attempts.
        this.settled = true;
        attempt.finished = true;
        if (attempt.watchdogTimer !== null) {
          workerClearTimeout(attempt.watchdogTimer);
          attempt.watchdogTimer = null;
        }
        this.activeAttempts.delete(attempt);
        this.cleanupAll();

        const finishedAt = this.now();
        this.winningHeaders = response.headers;
        this.stats.loading.first = attempt.firstByteAt || finishedAt;
        this.stats.loading.end = finishedAt;
        this.stats.loaded = finalByteLength;
        this.stats.total = finalByteLength;
        this.stats.chunkCount = Math.max(1, attempt.chunkCount);
        this.stats.retry = attemptIndex;

        const hedgedWin = attemptIndex > 0;
        this.runtime.onLoadComplete?.({
          kind,
          url: context.url,
          durationMs: Math.max(0, finishedAt - loadStart),
          bytes: finalByteLength,
          winnerAttempt: attemptIndex,
          hedgedWin,
          stallTriggersForLoad,
        });

        callbacks.onSuccess(
          {
            url: response.url || context.url,
            data: finalData,
          },
          this.stats,
          context,
          response
        );
      };

      void run();
    };

    const useWorker =
      typeof this.runtime.shouldUseWorkerFetch === "function" &&
      this.runtime.shouldUseWorkerFetch();

    if (useWorker) {
      const transport = this.runtime.workerFetchTransport ?? getDefaultWorkerFetchTransport();
      const reqHeaders: Array<[string, string]> = [];
      if (context.headers) {
        for (const [k, v] of Object.entries(context.headers)) {
          if (typeof v === "string") reqHeaders.push([k, v]);
        }
      }
      if (
        typeof context.rangeStart === "number" &&
        typeof context.rangeEnd === "number" &&
        context.rangeEnd > context.rangeStart
      ) {
        reqHeaders.push(["Range", `bytes=${context.rangeStart}-${context.rangeEnd - 1}`]);
      }

      const abortFn = transport.startLoad(
        {
          url: context.url,
          responseType: context.responseType === "text" ? "text" : "arraybuffer",
          kind,
          headers: reqHeaders,
          stallTimeoutMs,
          hardTimeoutMs,
          maxAttempts,
        },
        {
          onStall: (event) => {
            if (this.settled) return;
            this.runtime.onStallTrigger?.(event);
          },
          onSuccess: (result) => {
            if (this.settled) return;
            this.settled = true;
            this.abortWorkerLoad = null;
            this.cleanupAll();

            const finishedAt = this.now();
            const hdrs = new Headers();
            for (const [k, v] of result.headers) {
              try {
                hdrs.set(k, v);
              } catch {
                // ignore invalid header names
              }
            }
            this.winningHeaders = hdrs;
            this.stats.loading.first = loadStart + result.firstByteOffsetMs;
            this.stats.loading.end = finishedAt;
            this.stats.loaded = result.bytes;
            this.stats.total = result.bytes;
            this.stats.chunkCount = Math.max(1, result.chunkCount);
            this.stats.retry = result.winnerAttempt;

            this.runtime.onLoadComplete?.({
              kind,
              url: context.url,
              durationMs: Math.max(0, result.durationMs),
              bytes: result.bytes,
              winnerAttempt: result.winnerAttempt,
              hedgedWin: result.hedgedWin,
              stallTriggersForLoad: result.stallTriggersForLoad,
            });

            callbacks.onSuccess(
              {
                url: result.finalUrl || context.url,
                data: result.data,
              },
              this.stats,
              context,
              null
            );
          },
          onError: (code, text) => {
            this.abortWorkerLoad = null;
            finishError(code, text, null);
          },
          onTimeout: (elapsedHardMs) => {
            this.abortWorkerLoad = null;
            finishTimeout(elapsedHardMs || hardTimeoutMs);
          },
          onWorkerFailed: () => {
            this.abortWorkerLoad = null;
            startMainThreadLoad();
          },
        }
      );

      if (abortFn) {
        this.abortWorkerLoad = abortFn;
        return;
      }
    }

    startMainThreadLoad();
  }

  public abort(): void {
    if (this.settled) return;
    this.settled = true;
    this.stats.aborted = true;
    this.cleanupAll();
    if (this.callbacks && this.context) {
      this.callbacks.onAbort?.(this.stats, this.context, null);
    }
  }

  public destroy(): void {
    this.abort();
    this.context = null;
    this.callbacks = null;
    this.winningHeaders = null;
  }

  private cleanupAll(): void {
    if (this.abortWorkerLoad) {
      const abortFn = this.abortWorkerLoad;
      this.abortWorkerLoad = null;
      abortFn();
    }
    if (this.hardTimeoutTimer !== null) {
      workerClearTimeout(this.hardTimeoutTimer);
      this.hardTimeoutTimer = null;
    }
    for (const attempt of this.activeAttempts) {
      attempt.abort();
    }
    this.activeAttempts.clear();
  }
}

/**
 * Creates a constructor class compatible with `hls.js`'s `config.loader`.
 */
export function createResilientLoaderClass(
  runtime: ResilientLoaderRuntimeOptions
): new (config: HlsConfig) => ResilientHlsLoader {
  return class BoundResilientHlsLoader extends ResilientHlsLoader {
    constructor(config: HlsConfig) {
      super(config, runtime);
    }
  };
}
