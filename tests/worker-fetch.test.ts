import { describe, it, expect, vi } from "vitest";
import type { HlsConfig, LoaderCallbacks, LoaderConfiguration, LoaderContext } from "hls.js";
import {
  WorkerFetchTransport,
  type MinimalFetchWorker,
} from "../src/core/worker-fetch";
import { ResilientHlsLoader } from "../src/core/resilient-hls-loader";

class FakeFetchWorker implements MinimalFetchWorker {
  public onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
  public onerror: ((ev: ErrorEvent) => void) | null = null;
  public posted: Array<{ data: unknown; transfer?: Transferable[] }> = [];
  public terminated = false;

  public postMessage(data: unknown, transfer?: Transferable[]): void {
    this.posted.push({ data, transfer });
  }

  public terminate(): void {
    this.terminated = true;
  }

  public emitMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }

  public emitError(): void {
    this.onerror?.({} as ErrorEvent);
  }
}

describe("WorkerFetchTransport & ResilientHlsLoader integration", () => {
  const dummyConfig = {} as HlsConfig;
  const dummyLoaderConfig = {} as LoaderConfiguration;

  it("offloads segment load to Dedicated Fetch Worker, forwards stall events, and returns ArrayBuffer", () => {
    const fakeWorker = new FakeFetchWorker();
    const transport = new WorkerFetchTransport(() => fakeWorker);
    const onStallTrigger = vi.fn();
    const onLoadComplete = vi.fn();
    const onSuccess = vi.fn();

    const loader = new ResilientHlsLoader(dummyConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      shouldUseWorkerFetch: () => true,
      workerFetchTransport: transport,
      onStallTrigger,
      onLoadComplete,
    });

    const context: LoaderContext = {
      url: "https://video-edge-abc.fra02.abs.hls.ttvnw.net/v1/segment/123.ts",
      responseType: "arraybuffer",
      type: "media-fragment" as LoaderContext["type"],
      headers: { "X-Test": "1" },
      rangeStart: 0,
      rangeEnd: 1024,
    };

    const callbacks: LoaderCallbacks<LoaderContext> = {
      onSuccess,
      onError: vi.fn(),
      onTimeout: vi.fn(),
      onProgress: vi.fn(),
    };

    loader.load(context, dummyLoaderConfig, callbacks);

    expect(transport.isActive()).toBe(true);
    expect(fakeWorker.posted).toHaveLength(1);
    const loadMsg = fakeWorker.posted[0].data as Record<string, unknown>;
    expect(loadMsg.op).toBe("load");
    expect(loadMsg.url).toBe(context.url);
    expect(loadMsg.responseType).toBe("arraybuffer");
    expect(loadMsg.headers).toEqual([
      ["X-Test", "1"],
      ["Range", "bytes=0-1023"],
    ]);

    const id = loadMsg.id as number;
    fakeWorker.emitMessage({
      op: "stall",
      id,
      kind: "segment",
      url: context.url,
      attemptIndex: 0,
      bytesSoFar: 4096,
      elapsedMs: 912,
      phase: "stream",
    });
    expect(onStallTrigger).toHaveBeenCalledWith({
      kind: "segment",
      url: context.url,
      attemptIndex: 0,
      bytesSoFar: 4096,
      elapsedMs: 912,
      phase: "stream",
    });

    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    fakeWorker.emitMessage({
      op: "success",
      id,
      finalUrl: context.url,
      data: buf,
      bytes: 4,
      firstByteOffsetMs: 45,
      durationMs: 120,
      chunkCount: 2,
      winnerAttempt: 1,
      hedgedWin: true,
      stallTriggersForLoad: 1,
      headers: [["age", "3"]],
    });

    expect(onLoadComplete).toHaveBeenCalledWith({
      kind: "segment",
      url: context.url,
      durationMs: 120,
      bytes: 4,
      winnerAttempt: 1,
      hedgedWin: true,
      stallTriggersForLoad: 1,
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess.mock.calls[0][0]).toEqual({ url: context.url, data: buf });
    expect(loader.getCacheAge()).toBe(3);
  });

  it("sends abort message to worker when loader.abort() is called", () => {
    const fakeWorker = new FakeFetchWorker();
    const transport = new WorkerFetchTransport(() => fakeWorker);
    const onAbort = vi.fn();

    const loader = new ResilientHlsLoader(dummyConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      shouldUseWorkerFetch: () => true,
      workerFetchTransport: transport,
    });

    loader.load(
      {
        url: "https://example.com/playlist.m3u8",
        responseType: "text",
        type: "level" as LoaderContext["type"],
      },
      dummyLoaderConfig,
      {
        onSuccess: vi.fn(),
        onError: vi.fn(),
        onTimeout: vi.fn(),
        onAbort,
      }
    );

    const id = (fakeWorker.posted[0].data as { id: number }).id;
    loader.abort();

    expect(fakeWorker.posted).toHaveLength(2);
    expect(fakeWorker.posted[1].data).toEqual({ op: "abort", id });
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it("automatically falls back to main-thread fetchFn if the Worker crashes mid-load", async () => {
    const fakeWorker = new FakeFetchWorker();
    const transport = new WorkerFetchTransport(() => fakeWorker);

    const fallbackFetch = vi.fn(async () => {
      return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }) as unknown as typeof fetch;

    const resultPromise = new Promise<string>((resolve, reject) => {
      const loader = new ResilientHlsLoader(dummyConfig, {
        getSegmentStallTimeoutMs: () => 900,
        getPlaylistTimeoutMs: () => 750,
        fetchFn: fallbackFetch,
        shouldUseWorkerFetch: () => true,
        workerFetchTransport: transport,
      });

      loader.load(
        {
          url: "https://example.com/live.m3u8",
          responseType: "text",
          type: "level" as LoaderContext["type"],
        },
        dummyLoaderConfig,
        {
          onSuccess: (resp) => resolve(String(resp.data)),
          onError: (err) => reject(new Error(err.text)),
          onTimeout: () => reject(new Error("timeout")),
        }
      );

      // Simulate sudden Worker crash right after load started
      fakeWorker.emitError();
    });

    const data = await resultPromise;
    expect(data).toContain("#EXTM3U");
    expect(fallbackFetch).toHaveBeenCalledTimes(1);
    expect(transport.isActive()).toBe(false);
    expect(fakeWorker.terminated).toBe(true);
  });

  it("forwards HTTP error and hard timeout from Worker cleanly", () => {
    const fakeWorker = new FakeFetchWorker();
    const transport = new WorkerFetchTransport(() => fakeWorker);
    const onError = vi.fn();
    const onTimeout = vi.fn();

    const loader1 = new ResilientHlsLoader(dummyConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      shouldUseWorkerFetch: () => true,
      workerFetchTransport: transport,
    });
    loader1.load(
      { url: "https://example.com/expired.m3u8", responseType: "text", type: "level" as LoaderContext["type"] },
      dummyLoaderConfig,
      { onSuccess: vi.fn(), onError, onTimeout }
    );
    const id1 = (fakeWorker.posted[0].data as { id: number }).id;
    fakeWorker.emitMessage({ op: "error", id: id1, code: 403, text: "Forbidden" });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toEqual({ code: 403, text: "Forbidden" });

    const loader2 = new ResilientHlsLoader(dummyConfig, {
      getSegmentStallTimeoutMs: () => 900,
      getPlaylistTimeoutMs: () => 750,
      shouldUseWorkerFetch: () => true,
      workerFetchTransport: transport,
    });
    loader2.load(
      { url: "https://example.com/hung.ts", responseType: "arraybuffer", type: "media-fragment" as LoaderContext["type"] },
      dummyLoaderConfig,
      { onSuccess: vi.fn(), onError, onTimeout }
    );
    const id2 = (fakeWorker.posted[1].data as { id: number }).id;
    fakeWorker.emitMessage({ op: "timeout", id: id2, hardTimeoutMs: 5000 });
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });
});
