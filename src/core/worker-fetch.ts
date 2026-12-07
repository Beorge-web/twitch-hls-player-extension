import type { ResourceKind, StallTriggerEvent } from "./resilient-hls-loader";

export interface MinimalFetchWorker {
  postMessage: (data: unknown) => void;
  terminate: () => void;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
}

export type FetchWorkerFactory = () => MinimalFetchWorker | null;

export interface WorkerFetchRequest {
  url: string;
  responseType: "text" | "arraybuffer";
  kind: ResourceKind;
  headers: Array<[string, string]>;
  stallTimeoutMs: number;
  hardTimeoutMs: number;
  maxAttempts: number;
}

export interface WorkerFetchSuccess {
  finalUrl: string;
  data: string | ArrayBuffer;
  bytes: number;
  firstByteOffsetMs: number;
  durationMs: number;
  chunkCount: number;
  winnerAttempt: number;
  hedgedWin: boolean;
  stallTriggersForLoad: number;
  headers: Array<[string, string]>;
}

export interface WorkerFetchHandlers {
  onStall: (event: StallTriggerEvent) => void;
  onSuccess: (result: WorkerFetchSuccess) => void;
  onError: (code: number, text: string) => void;
  onTimeout: (hardTimeoutMs: number) => void;
  onWorkerFailed: () => void;
}

const FETCH_WORKER_SCRIPT = `
const NON_RETRYABLE = new Set([400, 401, 403, 404, 410]);
const activeLoads = new Map();

function concatChunks(chunks, totalBytes) {
  if (chunks.length === 0) return new ArrayBuffer(0);
  if (chunks.length === 1) {
    const s = chunks[0];
    if (s.byteOffset === 0 && s.byteLength === s.buffer.byteLength) {
      return s.buffer;
    }
    return s.slice().buffer;
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    merged.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return merged.buffer;
}

function extractHeaders(headers) {
  const out = [];
  try {
    headers.forEach(function (v, k) {
      out.push([k, v]);
    });
  } catch (e) {}
  return out;
}

function startLoad(msg) {
  const id = msg.id;
  const url = msg.url;
  const responseType = msg.responseType;
  const kind = msg.kind;
  const reqHeaders = Array.isArray(msg.headers) ? msg.headers : [];
  const stallTimeoutMs = Math.max(100, msg.stallTimeoutMs || 900);
  const hardTimeoutMs = Math.max(stallTimeoutMs * 2 + 500, msg.hardTimeoutMs || 5000);
  const maxAttempts = Math.max(1, msg.maxAttempts || 3);

  const loadStart = performance.now();
  const activeAttempts = new Set();
  let settled = false;
  let launchedCount = 0;
  let stallTriggersForLoad = 0;
  let lastError = { code: 0, text: "Network error" };
  let hardTimer = null;

  function cleanupAll() {
    if (hardTimer !== null) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
    activeAttempts.forEach(function (a) { a.abort(); });
    activeAttempts.clear();
    activeLoads.delete(id);
  }

  function finishError(code, text) {
    if (settled) return;
    settled = true;
    cleanupAll();
    self.postMessage({ op: "error", id: id, code: code, text: text });
  }

  function finishTimeout() {
    if (settled) return;
    settled = true;
    cleanupAll();
    self.postMessage({ op: "timeout", id: id, hardTimeoutMs: hardTimeoutMs });
  }

  activeLoads.set(id, {
    abort: function () {
      if (settled) return;
      settled = true;
      cleanupAll();
    }
  });

  hardTimer = setTimeout(finishTimeout, hardTimeoutMs);

  function launchAttempt() {
    if (settled || launchedCount >= maxAttempts) return;
    const attemptIndex = launchedCount++;
    const controller = new AbortController();
    const attemptStart = performance.now();

    const attempt = {
      index: attemptIndex,
      controller: controller,
      reader: null,
      watchdogTimer: null,
      stalled: false,
      aborted: false,
      finished: false,
      firstByteAt: 0,
      lastChunkAt: attemptStart,
      loadedBytes: 0,
      chunkCount: 0,
      abort: function () {
        if (attempt.aborted) return;
        attempt.aborted = true;
        if (attempt.watchdogTimer !== null) {
          clearTimeout(attempt.watchdogTimer);
          attempt.watchdogTimer = null;
        }
        if (attempt.reader) {
          const r = attempt.reader;
          attempt.reader = null;
          try { r.cancel().catch(function () {}); } catch (e) {}
        }
        try { attempt.controller.abort(); } catch (e) {}
      }
    };

    activeAttempts.add(attempt);

    function armWatchdog(phase) {
      if (attempt.watchdogTimer !== null) {
        clearTimeout(attempt.watchdogTimer);
        attempt.watchdogTimer = null;
      }
      if (settled || attempt.aborted || attempt.finished) return;

      attempt.watchdogTimer = setTimeout(function () {
        attempt.watchdogTimer = null;
        if (settled || attempt.aborted || attempt.finished) return;

        attempt.stalled = true;
        stallTriggersForLoad += 1;

        self.postMessage({
          op: "stall",
          id: id,
          kind: kind,
          url: url,
          attemptIndex: attemptIndex,
          bytesSoFar: attempt.loadedBytes,
          elapsedMs: Math.round(performance.now() - attempt.lastChunkAt),
          phase: phase
        });

        if (launchedCount < maxAttempts) {
          const stalledList = [];
          activeAttempts.forEach(function (a) {
            if (a.stalled && !a.aborted && !a.finished) stalledList.push(a);
          });
          if (stalledList.length >= 2) {
            stalledList[0].abort();
            activeAttempts.delete(stalledList[0]);
          }
          launchAttempt();
        }
      }, stallTimeoutMs);
    }

    function handleFailure(code, text) {
      if (attempt.watchdogTimer !== null) {
        clearTimeout(attempt.watchdogTimer);
        attempt.watchdogTimer = null;
      }
      attempt.finished = true;
      activeAttempts.delete(attempt);

      if (settled || attempt.aborted) return;
      lastError = { code: code, text: text };

      if (NON_RETRYABLE.has(code)) {
        finishError(code, text);
        return;
      }
      if (launchedCount < maxAttempts) {
        launchAttempt();
        return;
      }
      if (activeAttempts.size === 0) {
        finishError(lastError.code, lastError.text);
      }
    }

    (async function () {
      const headers = new Headers();
      for (let i = 0; i < reqHeaders.length; i++) {
        try { headers.set(reqHeaders[i][0], reqHeaders[i][1]); } catch (e) {}
      }

      const init = {
        method: "GET",
        headers: headers,
        mode: "cors",
        credentials: "omit",
        cache: attemptIndex > 0 ? "no-store" : "default",
        signal: controller.signal
      };

      armWatchdog("ttfb");

      let response;
      try {
        response = await fetch(url, init);
      } catch (err) {
        if (settled || attempt.aborted) return;
        handleFailure(0, (err && err.message) ? err.message : "Fetch failed");
        return;
      }

      if (settled || attempt.aborted) {
        if (response.body) { try { response.body.cancel().catch(function () {}); } catch (e) {} }
        return;
      }

      if (!response.ok) {
        if (response.body) { try { response.body.cancel().catch(function () {}); } catch (e) {} }
        handleFailure(response.status, response.statusText || ("HTTP " + response.status));
        return;
      }

      attempt.firstByteAt = performance.now();
      attempt.lastChunkAt = attempt.firstByteAt;

      const contentEncoding = response.headers.get("content-encoding");
      const contentLengthHeader = response.headers.get("content-length");
      const expectedLength = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;
      const hasExpectedLength = !contentEncoding && Number.isFinite(expectedLength) && expectedLength > 0;

      let finalData;
      let finalByteLength = 0;

      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        attempt.reader = reader;
        const chunks = [];

        try {
          while (true) {
            armWatchdog("stream");
            const res = await reader.read();
            if (settled || attempt.aborted) {
              try { reader.cancel().catch(function () {}); } catch (e) {}
              return;
            }
            if (res.done) break;
            const value = res.value;
            if (value && value.byteLength > 0) {
              attempt.lastChunkAt = performance.now();
              chunks.push(value);
              attempt.loadedBytes += value.byteLength;
              attempt.chunkCount += 1;
            }
          }
        } catch (err) {
          if (settled || attempt.aborted) return;
          handleFailure(0, (err && err.message) ? err.message : "Stream read error");
          return;
        } finally {
          attempt.reader = null;
        }

        if (attempt.watchdogTimer !== null) {
          clearTimeout(attempt.watchdogTimer);
          attempt.watchdogTimer = null;
        }
        if (settled || attempt.aborted) return;

        if (hasExpectedLength && attempt.loadedBytes < expectedLength) {
          handleFailure(0, "Truncated response (" + attempt.loadedBytes + "/" + expectedLength + " bytes)");
          return;
        }

        finalByteLength = attempt.loadedBytes;
        const buffer = concatChunks(chunks, finalByteLength);
        if (responseType === "text") {
          finalData = new TextDecoder("utf-8").decode(buffer);
        } else {
          finalData = buffer;
        }
      } else {
        armWatchdog("stream");
        try {
          if (responseType === "text") {
            finalData = await response.text();
            finalByteLength = new TextEncoder().encode(finalData).byteLength;
          } else {
            finalData = await response.arrayBuffer();
            finalByteLength = finalData.byteLength;
          }
          attempt.loadedBytes = finalByteLength;
          attempt.chunkCount = 1;
        } catch (err) {
          if (settled || attempt.aborted) return;
          handleFailure(0, (err && err.message) ? err.message : "Body read error");
          return;
        }
      }

      if (settled || attempt.aborted) return;

      settled = true;
      attempt.finished = true;
      if (attempt.watchdogTimer !== null) {
        clearTimeout(attempt.watchdogTimer);
        attempt.watchdogTimer = null;
      }
      activeAttempts.delete(attempt);
      cleanupAll();

      const finishedAt = performance.now();
      const respHeaders = extractHeaders(response.headers);
      const payload = {
        op: "success",
        id: id,
        finalUrl: response.url || url,
        data: finalData,
        bytes: finalByteLength,
        firstByteOffsetMs: Math.max(0, (attempt.firstByteAt || finishedAt) - loadStart),
        durationMs: Math.max(0, finishedAt - loadStart),
        chunkCount: Math.max(1, attempt.chunkCount),
        winnerAttempt: attemptIndex,
        hedgedWin: attemptIndex > 0,
        stallTriggersForLoad: stallTriggersForLoad,
        headers: respHeaders
      };

      if (finalData instanceof ArrayBuffer) {
        self.postMessage(payload, [finalData]);
      } else {
        self.postMessage(payload);
      }
    })();
  }

  launchAttempt();
}

self.onmessage = function (e) {
  const m = e.data;
  if (!m) return;
  if (m.op === "load") {
    startLoad(m);
  } else if (m.op === "abort") {
    const entry = activeLoads.get(m.id);
    if (entry) entry.abort();
  }
};
`;

function createDefaultFetchWorker(): MinimalFetchWorker | null {
  if (
    typeof Worker !== "function" ||
    typeof Blob !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return null;
  }
  try {
    const blob = new Blob([FETCH_WORKER_SCRIPT], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
    return worker;
  } catch {
    return null;
  }
}

interface WorkerMessage {
  op: "stall" | "success" | "error" | "timeout";
  id: number;
  kind?: ResourceKind;
  url?: string;
  attemptIndex?: number;
  bytesSoFar?: number;
  elapsedMs?: number;
  phase?: "ttfb" | "stream";
  finalUrl?: string;
  data?: string | ArrayBuffer;
  bytes?: number;
  firstByteOffsetMs?: number;
  durationMs?: number;
  chunkCount?: number;
  winnerAttempt?: number;
  hedgedWin?: boolean;
  stallTriggersForLoad?: number;
  headers?: Array<[string, string]>;
  code?: number;
  text?: string;
  hardTimeoutMs?: number;
}

/**
 * Offloads HLS playlist/segment HTTP `fetch()`, `ReadableStream` chunk reading,
 * byte-level stall watchdog timers, parallel hedged retries, and ArrayBuffer assembly
 * onto an unthrottled Dedicated Web Worker.
 *
 * Even if Chrome stalls or throttles the hidden tab's main thread for 1.5-5s, in-flight
 * downloads complete on the Worker thread and transfer the finished ArrayBuffer via
 * zero-copy Transferable as soon as the main thread processes messages.
 */
export class WorkerFetchTransport {
  private readonly factory: FetchWorkerFactory;
  private worker: MinimalFetchWorker | null = null;
  private initAttempted = false;
  private disabled = false;
  private nextId = 1;
  private pending = new Map<number, WorkerFetchHandlers>();

  constructor(factory: FetchWorkerFactory = createDefaultFetchWorker) {
    this.factory = factory;
  }

  public isActive(): boolean {
    return this.worker !== null && !this.disabled;
  }

  public startLoad(
    request: WorkerFetchRequest,
    handlers: WorkerFetchHandlers
  ): (() => void) | null {
    const worker = this.ensureWorker();
    if (!worker) return null;

    const id = this.nextId++;
    this.pending.set(id, handlers);

    try {
      worker.postMessage({
        op: "load",
        id,
        url: request.url,
        responseType: request.responseType,
        kind: request.kind,
        headers: request.headers,
        stallTimeoutMs: request.stallTimeoutMs,
        hardTimeoutMs: request.hardTimeoutMs,
        maxAttempts: request.maxAttempts,
      });
    } catch {
      this.pending.delete(id);
      this.disableAfterFailure();
      return null;
    }

    return () => {
      if (!this.pending.delete(id)) return;
      if (this.worker) {
        try {
          this.worker.postMessage({ op: "abort", id });
        } catch {
          // ignore
        }
      }
    };
  }

  public dispose(): void {
    this.pending.clear();
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    this.initAttempted = false;
    this.disabled = false;
  }

  private ensureWorker(): MinimalFetchWorker | null {
    if (this.disabled) return null;
    if (this.worker) return this.worker;
    if (this.initAttempted) return null;
    this.initAttempted = true;

    const w = this.factory();
    if (!w) {
      this.disabled = true;
      return null;
    }

    w.onmessage = (ev: MessageEvent<unknown>) => {
      const m = ev.data as WorkerMessage | null | undefined;
      if (!m || typeof m.id !== "number") return;
      const handlers = this.pending.get(m.id);
      if (!handlers) return;

      if (m.op === "stall") {
        handlers.onStall({
          kind: m.kind ?? "other",
          url: m.url ?? "",
          attemptIndex: m.attemptIndex ?? 0,
          bytesSoFar: m.bytesSoFar ?? 0,
          elapsedMs: m.elapsedMs ?? 0,
          phase: m.phase ?? "ttfb",
        });
        return;
      }

      this.pending.delete(m.id);

      if (m.op === "success") {
        handlers.onSuccess({
          finalUrl: m.finalUrl ?? "",
          data: m.data ?? new ArrayBuffer(0),
          bytes: m.bytes ?? 0,
          firstByteOffsetMs: m.firstByteOffsetMs ?? 0,
          durationMs: m.durationMs ?? 0,
          chunkCount: m.chunkCount ?? 1,
          winnerAttempt: m.winnerAttempt ?? 0,
          hedgedWin: Boolean(m.hedgedWin),
          stallTriggersForLoad: m.stallTriggersForLoad ?? 0,
          headers: Array.isArray(m.headers) ? m.headers : [],
        });
      } else if (m.op === "timeout") {
        handlers.onTimeout(m.hardTimeoutMs ?? 0);
      } else if (m.op === "error") {
        handlers.onError(m.code ?? 0, m.text ?? "Worker fetch error");
      }
    };

    w.onerror = () => {
      this.disableAfterFailure();
    };

    this.worker = w;
    return w;
  }

  private disableAfterFailure(): void {
    this.disabled = true;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const handlers of entries) {
      try {
        handlers.onWorkerFailed();
      } catch {
        // ignore
      }
    }
  }
}

const defaultWorkerFetchTransport = new WorkerFetchTransport();

export function getDefaultWorkerFetchTransport(): WorkerFetchTransport {
  return defaultWorkerFetchTransport;
}

export function isFetchWorkerActive(): boolean {
  return defaultWorkerFetchTransport.isActive();
}
