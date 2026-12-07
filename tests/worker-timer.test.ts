import { describe, it, expect, vi } from "vitest";
import { WorkerTimerScheduler, type MinimalWorker } from "../src/core/worker-timer";

function createMockWorker(): MinimalWorker & {
  posted: unknown[];
  terminated: boolean;
  emitTick: (id: number) => void;
  emitError: () => void;
} {
  const w = {
    posted: [] as unknown[],
    terminated: false,
    onmessage: null as ((ev: MessageEvent<unknown>) => void) | null,
    onerror: null as ((ev: ErrorEvent) => void) | null,
    postMessage(data: unknown) {
      w.posted.push(data);
    },
    terminate() {
      w.terminated = true;
    },
    emitTick(id: number) {
      w.onmessage?.({ data: id } as MessageEvent<unknown>);
    },
    emitError() {
      w.onerror?.({ type: "error" } as ErrorEvent);
    },
  };
  return w;
}

describe("WorkerTimerScheduler", () => {
  it("routes setTimeout/clearTimeout and setInterval/clearInterval through the Dedicated Worker", () => {
    const mockWorker = createMockWorker();
    const scheduler = new WorkerTimerScheduler(() => mockWorker);

    const onTimeout = vi.fn();
    const tId = scheduler.setTimeout(onTimeout, 250, "a", 42);
    expect(scheduler.isUsingWorker()).toBe(true);
    expect(mockWorker.posted).toContainEqual({ t: 0, id: tId, ms: 250 });

    mockWorker.emitTick(tId);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout).toHaveBeenCalledWith("a", 42);

    // Second tick for one-shot timeout is ignored
    mockWorker.emitTick(tId);
    expect(onTimeout).toHaveBeenCalledTimes(1);

    const onInterval = vi.fn();
    const ivId = scheduler.setInterval(onInterval, 800);
    expect(mockWorker.posted).toContainEqual({ t: 1, id: ivId, ms: 800 });

    mockWorker.emitTick(ivId);
    mockWorker.emitTick(ivId);
    expect(onInterval).toHaveBeenCalledTimes(2);

    scheduler.clearInterval(ivId);
    expect(mockWorker.posted).toContainEqual({ t: 2, id: ivId });
    mockWorker.emitTick(ivId);
    expect(onInterval).toHaveBeenCalledTimes(2);

    scheduler.dispose();
    expect(mockWorker.terminated).toBe(true);
  });

  it("cancels pending timeout before firing", () => {
    const mockWorker = createMockWorker();
    const scheduler = new WorkerTimerScheduler(() => mockWorker);
    const fn = vi.fn();

    const id = scheduler.setTimeout(fn, 500);
    scheduler.clearTimeout(id);
    mockWorker.emitTick(id);

    expect(fn).not.toHaveBeenCalled();
    expect(mockWorker.posted).toContainEqual({ t: 2, id });
    scheduler.dispose();
  });

  it("gracefully falls back to native timers when Worker is unavailable or crashes", () => {
    vi.useFakeTimers();
    try {
      const scheduler = new WorkerTimerScheduler(() => null);
      const fn = vi.fn();
      scheduler.setTimeout(fn, 100);
      expect(scheduler.isUsingWorker()).toBe(false);
      vi.advanceTimersByTime(100);
      expect(fn).toHaveBeenCalledTimes(1);

      const crashingWorker = createMockWorker();
      const scheduler2 = new WorkerTimerScheduler(() => crashingWorker);
      const intervalFn = vi.fn();
      const iv = scheduler2.setInterval(intervalFn, 500);
      expect(scheduler2.isUsingWorker()).toBe(true);

      crashingWorker.emitError();
      expect(scheduler2.isUsingWorker()).toBe(false);
      expect(crashingWorker.terminated).toBe(true);

      vi.advanceTimersByTime(1000);
      expect(intervalFn).toHaveBeenCalledTimes(1);
      scheduler2.clearInterval(iv);
      vi.advanceTimersByTime(2000);
      expect(intervalFn).toHaveBeenCalledTimes(1);
      scheduler2.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
