import { describe, it, expect, vi } from "vitest";
import {
  intersectSourceBufferRanges,
  WorkerMediaProxy,
} from "../src/core/worker-media-proxy";

function fakeTimeRanges(pairs: Array<[number, number]>): TimeRanges {
  return {
    length: pairs.length,
    start: (i: number) => pairs[i][0],
    end: (i: number) => pairs[i][1],
  } as unknown as TimeRanges;
}

describe("intersectSourceBufferRanges", () => {
  it("computes the exact intersection across video and audio SourceBuffers", () => {
    const res = intersectSourceBufferRanges([
      [{ start: 10, end: 24 }],
      [{ start: 10.05, end: 23.92 }],
    ]);
    expect(res).toEqual([{ start: 10.05, end: 23.92 }]);
  });

  it("handles disjoint ranges cleanly", () => {
    const res = intersectSourceBufferRanges([
      [
        { start: 0, end: 10 },
        { start: 15, end: 25 },
      ],
      [{ start: 8, end: 18 }],
    ]);
    expect(res).toEqual([
      { start: 8, end: 10 },
      { start: 15, end: 18 },
    ]);
  });
});

describe("WorkerMediaProxy", () => {
  it("reads buffered live from Worker MediaSource and extrapolates currentTime during a 10s main-thread freeze", () => {
    let clockMs = 1000;
    let videoEnd = 30.0;
    let audioEnd = 29.95;

    const fakeMs = {
      duration: Infinity,
      activeSourceBuffers: [
        { get buffered() { return fakeTimeRanges([[10, videoEnd]]); } },
        { get buffered() { return fakeTimeRanges([[10, audioEnd]]); } },
      ],
      sourceBuffers: [],
    } as unknown as MediaSource;

    const onAttachSourceToken = vi.fn(() => fakeMs);
    const onSeek = vi.fn();

    const proxy = new WorkerMediaProxy({
      onAttachSourceToken,
      onDetachSource: vi.fn(),
      onSeek,
      onPlay: vi.fn(),
      onSetPlaybackRate: vi.fn(),
      now: () => clockMs,
    });

    proxy.src = "thp-ms-handle://1";
    expect(onAttachSourceToken).toHaveBeenCalledWith("thp-ms-handle://1");
    expect(proxy.duration).toBe(Infinity);

    proxy.applyMainSync({
      currentTime: 25.0,
      paused: false,
      playbackRate: 1.0,
      readyState: 4,
      seeking: false,
      ended: false,
      errorCode: null,
      errorMessage: null,
      width: 1920,
      height: 1080,
    });

    // Simulate 10 seconds passing with ZERO main-thread syncs while Worker keeps appending segments!
    clockMs += 4000;
    videoEnd = 34.0;
    audioEnd = 33.95;
    expect(proxy.currentTime).toBeCloseTo(29.0, 2);
    expect(proxy.buffered.end(0)).toBe(33.95);
    expect(proxy.readyState).toBe(4);

    clockMs += 6000;
    videoEnd = 40.0;
    audioEnd = 39.95;
    expect(proxy.currentTime).toBeCloseTo(35.0, 2);
    expect(proxy.readyState).toBe(4);
  });

  it("clamps extrapolated currentTime near buffered end if buffer runs dry and does not extrapolate when paused", () => {
    let clockMs = 1000;
    const fakeMs = {
      duration: Infinity,
      activeSourceBuffers: [{ buffered: fakeTimeRanges([[10, 28]]) }],
      sourceBuffers: [],
    } as unknown as MediaSource;

    const proxy = new WorkerMediaProxy({
      onAttachSourceToken: () => fakeMs,
      onDetachSource: vi.fn(),
      onSeek: vi.fn(),
      onPlay: vi.fn(),
      onSetPlaybackRate: vi.fn(),
      now: () => clockMs,
    });
    proxy.src = "thp-ms-handle://1";

    proxy.applyMainSync({
      currentTime: 25.0,
      paused: false,
      playbackRate: 1.0,
      readyState: 4,
      seeking: false,
      ended: false,
      errorCode: null,
      errorMessage: null,
      width: 1920,
      height: 1080,
    });

    clockMs += 20_000;
    expect(proxy.currentTime).toBeCloseTo(28.05, 2);
    expect(proxy.readyState).toBe(2);

    proxy.applyMainSync({
      currentTime: 26.0,
      paused: true,
      playbackRate: 1.0,
      readyState: 4,
      seeking: false,
      ended: false,
      errorCode: null,
      errorMessage: null,
      width: 1920,
      height: 1080,
    });
    clockMs += 5000;
    expect(proxy.currentTime).toBe(26.0);
  });
});
