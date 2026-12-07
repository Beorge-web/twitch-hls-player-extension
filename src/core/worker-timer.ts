type TimerCallback = (...args: unknown[]) => void;

interface PendingTimer {
  callback: TimerCallback;
  args: unknown[];
  repeat: boolean;
  nativeId: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | null;
}

const WORKER_SCRIPT = `
const timers = new Map();
self.onmessage = function (e) {
  const m = e.data;
  if (!m) return;
  if (m.t === 0) {
    const tid = setTimeout(function () {
      timers.delete(m.id);
      self.postMessage(m.id);
    }, m.ms);
    timers.set(m.id, { tid: tid, iv: false });
  } else if (m.t === 1) {
    const tid = setInterval(function () {
      self.postMessage(m.id);
    }, m.ms);
    timers.set(m.id, { tid: tid, iv: true });
  } else if (m.t === 2) {
    const entry = timers.get(m.id);
    if (entry) {
      timers.delete(m.id);
      if (entry.iv) clearInterval(entry.tid);
      else clearTimeout(entry.tid);
    }
  }
};
`;

export interface MinimalWorker {
  postMessage: (data: unknown) => void;
  terminate: () => void;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
}

export type WorkerFactory = () => MinimalWorker | null;

function createDefaultBlobWorker(): MinimalWorker | null {
  // Inside a Dedicated Web Worker, native setTimeout/setInterval are already unthrottled —
  // never spawn a nested timer worker.
  if (typeof window === "undefined") {
    return null;
  }
  if (
    typeof Worker !== "function" ||
    typeof Blob !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return null;
  }
  try {
    const blob = new Blob([WORKER_SCRIPT], { type: "application/javascript" });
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

/**
 * Unthrottled timer scheduler backed by a Dedicated Web Worker.
 *
 * Chrome throttles main-thread `setTimeout`/`setInterval` to 1000ms (and up to 8-60s
 * under 1% CPU budget / Intensive Wake Up Throttling when Twitch chat + 7TV run in a
 * hidden tab). Dedicated Worker timers deliver ticks over `postMessage` (which uses
 * Chromium's unthrottled posted-message task queue), keeping hls.js playlist polling,
 * segment loading, and stall watchdogs running on schedule in background tabs.
 */
export class WorkerTimerScheduler {
  private readonly factory: WorkerFactory;
  private worker: MinimalWorker | null = null;
  private workerInitAttempted = false;
  private nextId = 1;
  private pending = new Map<number, PendingTimer>();

  constructor(factory: WorkerFactory = createDefaultBlobWorker) {
    this.factory = factory;
  }

  public isUsingWorker(): boolean {
    return this.worker !== null;
  }

  public setTimeout(
    callback: TimerCallback,
    delayMs = 0,
    ...args: unknown[]
  ): number {
    return this.schedule(callback, delayMs, args, false);
  }

  public setInterval(
    callback: TimerCallback,
    delayMs = 0,
    ...args: unknown[]
  ): number {
    return this.schedule(callback, delayMs, args, true);
  }

  public clearTimeout(id: unknown): void {
    this.cancel(id);
  }

  public clearInterval(id: unknown): void {
    this.cancel(id);
  }

  public dispose(): void {
    for (const [, entry] of this.pending) {
      if (entry.nativeId !== null) {
        if (entry.repeat) {
          globalThis.clearInterval(entry.nativeId as ReturnType<typeof setInterval>);
        } else {
          globalThis.clearTimeout(entry.nativeId as ReturnType<typeof setTimeout>);
        }
      }
    }
    this.pending.clear();
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    this.workerInitAttempted = false;
  }

  private ensureWorker(): MinimalWorker | null {
    if (this.worker) return this.worker;
    if (this.workerInitAttempted) return null;
    this.workerInitAttempted = true;

    const w = this.factory();
    if (!w) return null;

    w.onmessage = (ev: { data: unknown }) => {
      const id = ev.data;
      if (typeof id !== "number") return;
      const entry = this.pending.get(id);
      if (!entry) return;
      if (!entry.repeat) {
        this.pending.delete(id);
      }
      entry.callback(...entry.args);
    };

    w.onerror = () => {
      this.fallbackToNativeAfterError();
    };

    this.worker = w;
    return w;
  }

  private fallbackToNativeAfterError(): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    // Re-arm any active intervals on native timers so nothing silently dies
    for (const [id, entry] of this.pending.entries()) {
      if (entry.nativeId !== null) continue;
      if (entry.repeat) {
        entry.nativeId = globalThis.setInterval(() => {
          if (!this.pending.has(id)) return;
          entry.callback(...entry.args);
        }, 1000);
      } else {
        entry.nativeId = globalThis.setTimeout(() => {
          if (!this.pending.delete(id)) return;
          entry.callback(...entry.args);
        }, 0);
      }
    }
  }

  private schedule(
    callback: TimerCallback,
    delayMs: number,
    args: unknown[],
    repeat: boolean
  ): number {
    const id = this.nextId++;
    const safeDelay =
      typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs > 0
        ? Math.floor(delayMs)
        : 0;

    const worker = this.ensureWorker();
    if (worker) {
      this.pending.set(id, { callback, args, repeat, nativeId: null });
      try {
        worker.postMessage({ t: repeat ? 1 : 0, id, ms: safeDelay });
        return id;
      } catch {
        this.pending.delete(id);
        this.fallbackToNativeAfterError();
      }
    }

    const entry: PendingTimer = { callback, args, repeat, nativeId: null };
    this.pending.set(id, entry);
    if (repeat) {
      entry.nativeId = globalThis.setInterval(() => {
        if (!this.pending.has(id)) return;
        callback(...args);
      }, safeDelay);
    } else {
      entry.nativeId = globalThis.setTimeout(() => {
        if (!this.pending.delete(id)) return;
        callback(...args);
      }, safeDelay);
    }
    return id;
  }

  private cancel(id: unknown): void {
    if (typeof id !== "number" || !Number.isFinite(id)) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);

    if (entry.nativeId !== null) {
      if (entry.repeat) {
        globalThis.clearInterval(entry.nativeId as ReturnType<typeof setInterval>);
      } else {
        globalThis.clearTimeout(entry.nativeId as ReturnType<typeof setTimeout>);
      }
      return;
    }

    if (this.worker) {
      try {
        this.worker.postMessage({ t: 2, id });
      } catch {
        // ignore
      }
    }
  }
}

const defaultScheduler = new WorkerTimerScheduler();

export function workerSetTimeout(
  callback: TimerCallback,
  delayMs?: number,
  ...args: unknown[]
): number {
  return defaultScheduler.setTimeout(callback, delayMs, ...args);
}

export function workerClearTimeout(id: unknown): void {
  defaultScheduler.clearTimeout(id);
}

export function workerSetInterval(
  callback: TimerCallback,
  delayMs?: number,
  ...args: unknown[]
): number {
  return defaultScheduler.setInterval(callback, delayMs, ...args);
}

export function workerClearInterval(id: unknown): void {
  defaultScheduler.clearInterval(id);
}

export function isWorkerTimerActive(): boolean {
  return defaultScheduler.isUsingWorker();
}
