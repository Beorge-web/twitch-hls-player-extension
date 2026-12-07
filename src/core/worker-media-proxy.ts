export interface TimeRangePair {
  start: number;
  end: number;
}

export interface SimpleTimeRanges {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

export function createTimeRanges(pairs: TimeRangePair[]): SimpleTimeRanges {
  const list = pairs.slice();
  return {
    get length() {
      return list.length;
    },
    start(index: number): number {
      if (index < 0 || index >= list.length) {
        throw new RangeError(`TimeRanges index ${index} out of bounds (${list.length})`);
      }
      return list[index].start;
    },
    end(index: number): number {
      if (index < 0 || index >= list.length) {
        throw new RangeError(`TimeRanges index ${index} out of bounds (${list.length})`);
      }
      return list[index].end;
    },
  };
}

function readRanges(tr: TimeRanges): TimeRangePair[] {
  const out: TimeRangePair[] = [];
  for (let i = 0; i < tr.length; i++) {
    const start = tr.start(i);
    const end = tr.end(i);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      out.push({ start, end });
    }
  }
  return out;
}

/**
 * Computes the HTML5 `HTMLMediaElement.buffered` intersection across all active
 * SourceBuffers owned by a Worker MediaSource.
 */
export function intersectSourceBufferRanges(
  lists: TimeRangePair[][]
): TimeRangePair[] {
  if (lists.length === 0) return [];
  let acc = lists[0];
  for (let i = 1; i < lists.length; i++) {
    const next = lists[i];
    const intersected: TimeRangePair[] = [];
    for (const a of acc) {
      for (const b of next) {
        const start = Math.max(a.start, b.start);
        const end = Math.min(a.end, b.end);
        if (end > start + 0.001) {
          intersected.push({ start, end });
        }
      }
    }
    acc = intersected;
    if (acc.length === 0) break;
  }
  return acc;
}

export interface MediaSyncSnapshot {
  currentTime: number;
  paused: boolean;
  playbackRate: number;
  readyState: number;
  seeking: boolean;
  ended: boolean;
  errorCode: number | null;
  errorMessage: string | null;
  width: number;
  height: number;
}

export interface WorkerMediaProxyCallbacks {
  onAttachSourceToken: (token: string) => MediaSource | null;
  onDetachSource: () => void;
  onSeek: (targetTime: number) => void;
  onPlay: () => void;
  onSetPlaybackRate: (rate: number) => void;
  now?: () => number;
}

type ListenerEntry = {
  listener: EventListenerOrEventListenerObject;
  once: boolean;
};

/**
 * Lightweight virtual `HTMLMediaElement` proxy running inside a Dedicated Web Worker
 * alongside `hls.js` + native Worker `MediaSource` (`MediaSourceHandle`).
 *
 * Key resilience properties:
 * 1. `buffered` and `duration` are read LIVE and SYNCHRONOUSLY directly from the Worker's
 *    own `MediaSource.activeSourceBuffers` — zero main-thread dependency.
 * 2. `currentTime` extrapolates smoothly from the last main-thread sync using the Worker's
 *    monotonic clock whenever the main thread is frozen/throttled (e.g. scrolling heavy tabs
 *    under Windows EcoQoS), so `hls.js` keeps fetching, transmuxing, and appending segments
 *    uninterruptedly!
 * 3. `readyState` automatically derives from live Worker `buffered` when main-thread syncs
 *    are delayed (> 600ms), preventing false stalls while hidden.
 */
export class WorkerMediaProxy {
  private readonly callbacks: WorkerMediaProxyCallbacks;
  private readonly now: () => number;
  private listeners = new Map<string, ListenerEntry[]>();

  private activeMediaSource: MediaSource | null = null;
  private _src = "";
  private _disableRemotePlayback = false;

  private syncedCurrentTime = 0;
  private lastSyncAtMs = 0;
  private _paused = false;
  private _playbackRate = 1.0;
  private syncedReadyState = 0;
  private _seeking = false;
  private _ended = false;
  private _error: { code: number; message: string } | null = null;
  private _width = 1920;
  private _height = 1080;

  public readonly mediaKeys = null;
  public readonly textTracks: unknown[] = [];
  public loop = false;
  public autoplay = true;

  constructor(callbacks: WorkerMediaProxyCallbacks) {
    this.callbacks = callbacks;
    this.now = callbacks.now ?? (() => performance.now());
  }

  public get src(): string {
    return this._src;
  }

  public set src(value: string) {
    const next = typeof value === "string" ? value : "";
    this._src = next;
    if (!next) {
      this.activeMediaSource = null;
      this.callbacks.onDetachSource();
      return;
    }
    this.activeMediaSource = this.callbacks.onAttachSourceToken(next);
  }

  public removeAttribute(name: string): void {
    if (name === "src") {
      this._src = "";
      this.activeMediaSource = null;
      this.callbacks.onDetachSource();
    }
  }

  public get disableRemotePlayback(): boolean {
    return this._disableRemotePlayback;
  }

  public set disableRemotePlayback(v: boolean) {
    this._disableRemotePlayback = Boolean(v);
  }

  public get width(): number {
    return this._width;
  }

  public get height(): number {
    return this._height;
  }

  public get paused(): boolean {
    return this._paused;
  }

  public get seeking(): boolean {
    return this._seeking;
  }

  public get ended(): boolean {
    return this._ended;
  }

  public get error(): { code: number; message: string } | null {
    return this._error;
  }

  public get duration(): number {
    if (this.activeMediaSource) {
      try {
        const d = this.activeMediaSource.duration;
        if (typeof d === "number") return d;
      } catch {
        // ignore if closed
      }
    }
    return Number.NaN;
  }

  public get buffered(): SimpleTimeRanges {
    const ms = this.activeMediaSource;
    if (!ms) {
      return createTimeRanges([]);
    }
    try {
      const list =
        ms.activeSourceBuffers && ms.activeSourceBuffers.length > 0
          ? ms.activeSourceBuffers
          : ms.sourceBuffers;
      if (!list || list.length === 0) {
        return createTimeRanges([]);
      }
      const perBuffer: TimeRangePair[][] = [];
      for (let i = 0; i < list.length; i++) {
        const sb = list[i];
        try {
          perBuffer.push(readRanges(sb.buffered));
        } catch {
          // SourceBuffer may have been removed mid-read
        }
      }
      if (perBuffer.length === 0) {
        return createTimeRanges([]);
      }
      return createTimeRanges(intersectSourceBufferRanges(perBuffer));
    } catch {
      return createTimeRanges([]);
    }
  }

  public get currentTime(): number {
    if (
      this._paused ||
      this._seeking ||
      this._ended ||
      this.lastSyncAtMs <= 0
    ) {
      return this.syncedCurrentTime;
    }

    const elapsedSec = Math.max(0, (this.now() - this.lastSyncAtMs) / 1000);
    // Avoid extrapolating before initial playback starts when nothing is buffered yet
    const ranges = this.buffered;
    if (ranges.length === 0) {
      return this.syncedCurrentTime;
    }

    const extrapolated = this.syncedCurrentTime + elapsedSec * this._playbackRate;
    const maxEnd = ranges.end(ranges.length - 1);

    // Clamp extrapolated playhead softly to the live buffered ceiling so if all tracks
    // truly stall we don't extrapolate past buffered data into infinity.
    if (extrapolated > maxEnd + 0.05) {
      return Math.max(this.syncedCurrentTime, maxEnd + 0.05);
    }
    return extrapolated;
  }

  public set currentTime(value: number) {
    if (!Number.isFinite(value) || value < 0) return;
    this.syncedCurrentTime = value;
    this.lastSyncAtMs = this.now();
    this._seeking = true;
    this.callbacks.onSeek(value);
    this.dispatchEvent(new Event("seeking"));
  }

  public get playbackRate(): number {
    return this._playbackRate;
  }

  public set playbackRate(value: number) {
    if (!Number.isFinite(value) || value <= 0) return;
    if (Math.abs(this._playbackRate - value) > 0.001) {
      this._playbackRate = value;
      this.callbacks.onSetPlaybackRate(value);
    }
  }

  public get readyState(): number {
    const syncAgeMs = this.lastSyncAtMs > 0 ? this.now() - this.lastSyncAtMs : Infinity;
    const derived = this.computeDerivedReadyState();
    if (syncAgeMs < 600) {
      return Math.max(this.syncedReadyState, derived);
    }
    return derived;
  }

  public applyMainSync(snap: MediaSyncSnapshot): void {
    const now = this.now();
    if (Number.isFinite(snap.currentTime) && snap.currentTime >= 0) {
      // If we just initiated a seek from the Worker (< 250ms ago) and main thread
      // sent an older pre-seek snapshot, don't overwrite the seek target backwards.
      const isStaleDuringSeek =
        this._seeking &&
        !snap.seeking &&
        now - this.lastSyncAtMs < 250 &&
        Math.abs(snap.currentTime - this.syncedCurrentTime) > 0.5;
      if (!isStaleDuringSeek) {
        this.syncedCurrentTime = snap.currentTime;
        this.lastSyncAtMs = now;
      }
    }
    this._paused = Boolean(snap.paused);
    if (Number.isFinite(snap.playbackRate) && snap.playbackRate > 0) {
      this._playbackRate = snap.playbackRate;
    }
    if (Number.isFinite(snap.readyState)) {
      this.syncedReadyState = snap.readyState;
    }
    this._seeking = Boolean(snap.seeking);
    this._ended = Boolean(snap.ended);
    this._error =
      snap.errorCode !== null
        ? { code: snap.errorCode, message: snap.errorMessage || "" }
        : null;
    if (snap.width > 0) this._width = snap.width;
    if (snap.height > 0) this._height = snap.height;
  }

  public dispatchSyntheticEvent(type: string): void {
    if (type === "seeked" || type === "playing") {
      this._seeking = false;
    }
    this.dispatchEvent(new Event(type));
  }

  public load(): void {
    // No-op: real video element resets automatically when srcObject is cleared/set
  }

  public play(): Promise<void> {
    this.callbacks.onPlay();
    return Promise.resolve();
  }

  public setMediaKeys(): Promise<void> {
    return Promise.resolve();
  }

  public querySelector(): null {
    return null;
  }

  public appendChild<T>(node: T): T {
    return node;
  }

  public getBoundingClientRect(): {
    width: number;
    height: number;
    top: number;
    left: number;
    right: number;
    bottom: number;
  } {
    return {
      width: this._width,
      height: this._height,
      top: 0,
      left: 0,
      right: this._width,
      bottom: this._height,
    };
  }

  public getVideoPlaybackQuality(): {
    totalVideoFrames: number;
    droppedVideoFrames: number;
  } {
    return { totalVideoFrames: 0, droppedVideoFrames: 0 };
  }

  public addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void {
    if (!listener) return;
    const once = typeof options === "object" && Boolean(options?.once);
    const arr = this.listeners.get(type) ?? [];
    if (!arr.some((e) => e.listener === listener)) {
      arr.push({ listener, once });
      this.listeners.set(type, arr);
    }
  }

  public removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null
  ): void {
    if (!listener) return;
    const arr = this.listeners.get(type);
    if (!arr) return;
    const next = arr.filter((e) => e.listener !== listener);
    if (next.length === 0) {
      this.listeners.delete(type);
    } else {
      this.listeners.set(type, next);
    }
  }

  public dispatchEvent(event: Event): boolean {
    const arr = this.listeners.get(event.type);
    if (!arr || arr.length === 0) return true;
    const snapshot = arr.slice();
    for (const entry of snapshot) {
      if (entry.once) {
        this.removeEventListener(event.type, entry.listener);
      }
      try {
        if (typeof entry.listener === "function") {
          entry.listener.call(this, event);
        } else {
          entry.listener.handleEvent(event);
        }
      } catch {
        // isolate listener exceptions
      }
    }
    return true;
  }

  private computeDerivedReadyState(): number {
    const ranges = this.buffered;
    if (ranges.length === 0) return 0;
    const ct = this.currentTime;
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges.start(i);
      const end = ranges.end(i);
      if (ct >= start - 0.15 && ct <= end + 0.15) {
        const ahead = end - ct;
        if (ahead >= 0.4) return 4;
        if (ahead > 0.05) return 3;
        return 2;
      }
    }
    return 1;
  }
}
