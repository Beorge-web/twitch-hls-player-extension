import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type {
  HlsConfig,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderContext,
  LoaderContextType,
} from "hls.js";
import {
  ResilientHlsLoader,
  type LoadCompleteEvent,
  type StallTriggerEvent,
} from "../src/core/resilient-hls-loader";

function makeLoaderConfig(maxLoadTimeMs = 5000): LoaderConfiguration {
  return {
    maxRetry: 0,
    timeout: maxLoadTimeMs,
    retryDelay: 0,
    maxRetryDelay: 0,
    loadPolicy: {
      maxTimeToFirstByteMs: maxLoadTimeMs,
      maxLoadTimeMs,
      timeoutRetry: null,
      errorRetry: null,
    },
  };
}

function makeSegmentContext(url = "https://d123.cloudfront.hls.ttvnw.net/v1/segment/seg1.ts"): LoaderContext {
  return {
    url,
    responseType: "arraybuffer",
    type: "media-fragment" as LoaderContextType,
  };
}

function makePlaylistContext(url = "https://eun11.playlist.ttvnw.net/v1/playlist/abc.m3u8"): LoaderContext {
  return {
    url,
    responseType: "text",
    type: "level" as LoaderContextType,
  };
}

function makePayload(size: number, seed = 42): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(size));
  for (let i = 0; i < size; i++) {
    buf[i] = (i * 31 + seed) & 0xff;
  }
  return buf;
}

describe("ResilientHlsLoader", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rescues a 15s mid-stream ReadableStream stall at ~900ms via parallel hedged retry and aborts the hung request", async () => {
    const fullBytes = makePayload(64 * 1024, 7);
    const firstChunk = fullBytes.slice(0, 4096);
    const signals: AbortSignal[] = [];
    const cacheModes: Array<RequestCache | undefined> = [];
    const stallEvents: StallTriggerEvent[] = [];
    const completeEvents: LoadCompleteEvent[] = [];

    let callIndex = 0;
    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      const attempt = callIndex++;
      if (init?.signal) signals.push(init.signal);
      cacheModes.push(init?.cache);

      if (attempt === 0) {
        // Reproduce CloudFront/eun11 bug: HTTP 200 arrives fast (42ms), sends first chunk,
        // then stalls for 15,000 ms mid-stream!
        await new Promise((r) => setTimeout(r, 42));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(firstChunk);
            const stallTimer = setTimeout(() => {
              try {
                controller.enqueue(fullBytes.slice(4096));
                controller.close();
              } catch {
                // aborted
              }
            }, 15_000);
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(stallTimer);
              try {
                controller.error(new DOMException("Aborted", "AbortError"));
              } catch {
                // already closed
              }
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(fullBytes.byteLength) },
        });
      }

      // Attempt #1 (hedged retry): downloads cleanly in 250ms total
      await new Promise((r) => setTimeout(r, 60));
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(fullBytes.slice(0, 32 * 1024));
          setTimeout(() => {
            controller.enqueue(fullBytes.slice(32 * 1024));
            controller.close();
          }, 190);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(fullBytes.byteLength) },
      });
    });

    let fakeNow = 0;
    const loader = new ResilientHlsLoader({} as HlsConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      fetchFn: mockFetch,
      now: () => fakeNow,
      onStallTrigger: (e) => stallEvents.push(e),
      onLoadComplete: (e) => completeEvents.push(e),
    });

    let receivedData: ArrayBuffer | null = null;
    let errored = false;
    let timedOut = false;

    const callbacks: LoaderCallbacks<LoaderContext> = {
      onSuccess: (response) => {
        receivedData = response.data as ArrayBuffer;
      },
      onError: () => {
        errored = true;
      },
      onTimeout: () => {
        timedOut = true;
      },
    };

    loader.load(makeSegmentContext(), makeLoaderConfig(), callbacks);

    // Advance in small increments so fakeNow mirrors timer progress
    for (let t = 0; t < 1500; t += 10) {
      fakeNow = t;
      await vi.advanceTimersByTimeAsync(10);
      if (receivedData) break;
    }

    expect(errored).toBe(false);
    expect(timedOut).toBe(false);
    expect(receivedData).not.toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Attempt #0 used default cache; Attempt #1 hedged retry MUST use cache: "no-store"
    expect(cacheModes[0]).toBe("default");
    expect(cacheModes[1]).toBe("no-store");

    // Watchdog triggered in mid-stream phase after ~900ms silence
    expect(stallEvents.length).toBe(1);
    expect(stallEvents[0].phase).toBe("stream");
    expect(stallEvents[0].bytesSoFar).toBe(4096);

    // Total delivery completed well under 1.5s (not 15s!)
    expect(completeEvents.length).toBe(1);
    expect(completeEvents[0].hedgedWin).toBe(true);
    expect(completeEvents[0].winnerAttempt).toBe(1);
    expect(completeEvents[0].durationMs).toBeLessThan(1400);

    // Stalled attempt #0 MUST have been aborted immediately when hedge won!
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    // Byte-for-byte integrity check
    const receivedBytes = new Uint8Array(receivedData!);
    expect(receivedBytes.byteLength).toBe(fullBytes.byteLength);
    expect(Buffer.compare(Buffer.from(receivedBytes), Buffer.from(fullBytes))).toBe(0);
  });

  it("hedges stalled playlist (*.playlist.ttvnw.net) after playlistTimeoutMs (~750ms)", async () => {
    const m3u8 = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg1.ts\n";
    let calls = 0;
    const stallEvents: StallTriggerEvent[] = [];

    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      const idx = calls++;
      if (idx === 0) {
        // Hang TTFB for 15s
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 15_000);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
        return new Response(m3u8, { status: 200 });
      }
      await new Promise((r) => setTimeout(r, 80));
      return new Response(m3u8, { status: 200 });
    });

    const loader = new ResilientHlsLoader({} as HlsConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      fetchFn: mockFetch,
      onStallTrigger: (e) => stallEvents.push(e),
    });

    let resultText = "";
    loader.load(makePlaylistContext(), makeLoaderConfig(3500), {
      onSuccess: (res) => {
        resultText = String(res.data);
      },
      onError: () => {},
      onTimeout: () => {},
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(stallEvents.length).toBe(1);
    expect(stallEvents[0].kind).toBe("playlist");
    expect(stallEvents[0].phase).toBe("ttfb");
    expect(resultText).toBe(m3u8);
  });

  it("handles double stall across attempt #0 and #1, winning on attempt #2", async () => {
    const payload = makePayload(8192, 99);
    let calls = 0;
    const signals: AbortSignal[] = [];

    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      const idx = calls++;
      if (init?.signal) signals.push(init.signal);

      if (idx < 2) {
        // Both attempt 0 and attempt 1 stall at TTFB
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 15_000);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
        return new Response(payload, { status: 200 });
      }

      await new Promise((r) => setTimeout(r, 50));
      return new Response(payload, { status: 200 });
    });

    const loader = new ResilientHlsLoader({} as HlsConfig, {
      getSegmentStallTimeoutMs: () => 800,
      getPlaylistTimeoutMs: () => 700,
      maxHedgedAttempts: 3,
      fetchFn: mockFetch,
    });

    let winnerData: ArrayBuffer | null = null;
    loader.load(makeSegmentContext(), makeLoaderConfig(5000), {
      onSuccess: (res) => {
        winnerData = res.data as ArrayBuffer;
      },
      onError: () => {},
      onTimeout: () => {},
    });

    await vi.advanceTimersByTimeAsync(1800);

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(winnerData).not.toBeNull();
    expect(winnerData!.byteLength).toBe(payload.byteLength);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(true);
  });

  it("detects truncated stream (loaded < content-length) and retries cleanly", async () => {
    const payload = makePayload(1000, 11);
    let calls = 0;

    const mockFetch: typeof fetch = vi.fn(async () => {
      const idx = calls++;
      if (idx === 0) {
        const truncated = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload.slice(0, 200));
            controller.close();
          },
        });
        return new Response(truncated, {
          status: 200,
          headers: { "content-length": "1000" },
        });
      }
      return new Response(payload, {
        status: 200,
        headers: { "content-length": "1000" },
      });
    });

    const loader = new ResilientHlsLoader({} as HlsConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      fetchFn: mockFetch,
    });

    let received: ArrayBuffer | null = null;
    loader.load(makeSegmentContext(), makeLoaderConfig(), {
      onSuccess: (res) => {
        received = res.data as ArrayBuffer;
      },
      onError: () => {},
      onTimeout: () => {},
    });

    await vi.advanceTimersByTimeAsync(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect((received as ArrayBuffer | null)?.byteLength).toBe(1000);
  });

  it("fails fast on HTTP 404 without launching useless retries", async () => {
    const mockFetch: typeof fetch = vi.fn(
      async () => new Response("Not Found", { status: 404, statusText: "Not Found" })
    );

    const loader = new ResilientHlsLoader({} as HlsConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      fetchFn: mockFetch,
    });

    let errorCode = 0;
    loader.load(makeSegmentContext(), makeLoaderConfig(), {
      onSuccess: () => {},
      onError: (err) => {
        errorCode = err.code;
      },
      onTimeout: () => {},
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(errorCode).toBe(404);
  });

  it("aborts all active attempts cleanly on abort() with zero lingering requests", async () => {
    const signals: AbortSignal[] = [];
    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      if (init?.signal) signals.push(init.signal);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 15_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
      return new Response(new Uint8Array(10), { status: 200 });
    });

    const loader = new ResilientHlsLoader({} as HlsConfig, {
      getSegmentStallTimeoutMs: () => 500,
      getPlaylistTimeoutMs: () => 500,
      fetchFn: mockFetch,
    });

    let aborted = false;
    loader.load(makeSegmentContext(), makeLoaderConfig(), {
      onSuccess: () => {},
      onError: () => {},
      onTimeout: () => {},
      onAbort: () => {
        aborted = true;
      },
    });

    await vi.advanceTimersByTimeAsync(600);
    expect(signals.length).toBe(2);

    loader.abort();
    expect(aborted).toBe(true);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it("serves pre-fetched master manifest without extra fetch round-trip", async () => {
    const masterUrl = "https://usher.ttvnw.net/api/channel/hls/nenormova.m3u8?p=123";
    const cachedM3u8 = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000\nhttps://eun12.playlist.ttvnw.net/v1/p.m3u8\n";
    let consumed = false;

    const mockFetch: typeof fetch = vi.fn(async () => new Response("network", { status: 200 }));

    const loader = new ResilientHlsLoader({} as HlsConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      fetchFn: mockFetch,
      consumePrefetchedManifest: (url) => {
        if (url === masterUrl && !consumed) {
          consumed = true;
          return cachedM3u8;
        }
        return null;
      },
    });

    let data = "";
    loader.load(makePlaylistContext(masterUrl), makeLoaderConfig(), {
      onSuccess: (res) => {
        data = String(res.data);
      },
      onError: () => {},
      onTimeout: () => {},
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(data).toBe(cachedM3u8);
  });

  it("cancels prefetched manifest microtask cleanly if abort() is called immediately", async () => {
    const masterUrl = "https://usher.ttvnw.net/api/channel/hls/nenormova.m3u8?p=456";
    const cachedM3u8 = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000\nhttps://eun12.playlist.ttvnw.net/v1/p.m3u8\n";

    const loader = new ResilientHlsLoader({} as HlsConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      fetchFn: vi.fn(),
      consumePrefetchedManifest: () => cachedM3u8,
    });

    let succeeded = false;
    let aborted = false;
    loader.load(makePlaylistContext(masterUrl), makeLoaderConfig(), {
      onSuccess: () => {
        succeeded = true;
      },
      onError: () => {},
      onTimeout: () => {},
      onAbort: () => {
        aborted = true;
      },
    });

    loader.abort();
    await vi.advanceTimersByTimeAsync(10);
    expect(aborted).toBe(true);
    expect(succeeded).toBe(false);
  });
});
