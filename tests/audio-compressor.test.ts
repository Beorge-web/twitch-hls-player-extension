import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FFZ_DEFAULT_COMPRESSOR } from "../src/core/types";
import { AudioCompressor } from "../src/main-world/audio-compressor";

interface MockNode {
  connections: Set<unknown>;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

function makeMockNode(): MockNode {
  const connections = new Set<unknown>();
  return {
    connections,
    connect: vi.fn((dest: unknown) => {
      connections.add(dest);
      return dest;
    }),
    disconnect: vi.fn((dest?: unknown) => {
      if (dest) connections.delete(dest);
      else connections.clear();
    }),
  };
}

describe("AudioCompressor (FFZ pipeline)", () => {
  const origAudioContext = globalThis.AudioContext;
  const origCompressor = globalThis.DynamicsCompressorNode;

  beforeEach(() => {
    (globalThis as unknown as Record<string, unknown>).AudioContext = function () {};
    (globalThis as unknown as Record<string, unknown>).DynamicsCompressorNode = function () {};
  });

  afterEach(() => {
    (globalThis as unknown as Record<string, unknown>).AudioContext = origAudioContext;
    (globalThis as unknown as Record<string, unknown>).DynamicsCompressorNode = origCompressor;
  });

  it("stays lazy with zero AudioContext overhead when disabled", () => {
    const createContext = vi.fn();
    const comp = new AudioCompressor({ createContext });
    const fakeVideo = {} as HTMLVideoElement;

    comp.attach(fakeVideo, { ...FFZ_DEFAULT_COMPRESSOR, enabled: false });
    expect(createContext).not.toHaveBeenCalled();
    expect(comp.isActive()).toBe(false);
  });

  it("routes source -> DynamicsCompressorNode -> GainNode -> destination with exact FFZ defaults when enabled, and bypasses when disabled", () => {
    const destination = { name: "destination" };
    const sourceNode = makeMockNode();
    const compNode = {
      ...makeMockNode(),
      threshold: { value: -24 },
      knee: { value: 30 },
      ratio: { value: 12 },
      attack: { value: 0.003 },
      release: { value: 0.25 },
      reduction: -6.4,
    };
    const gainNode = {
      ...makeMockNode(),
      gain: { value: 1 },
    };
    const mockCtx = {
      state: "running",
      destination,
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      createMediaElementSource: vi.fn(() => sourceNode),
      createDynamicsCompressor: vi.fn(() => compNode),
      createGain: vi.fn(() => gainNode),
    };

    const comp = new AudioCompressor({
      createContext: () => mockCtx as unknown as AudioContext,
    });
    const fakeVideo = {} as HTMLVideoElement;

    comp.attach(fakeVideo, { ...FFZ_DEFAULT_COMPRESSOR, enabled: true, gain: 1.4 });

    expect(comp.isActive()).toBe(true);
    expect(compNode.threshold.value).toBe(-50);
    expect(compNode.knee.value).toBe(40);
    expect(compNode.ratio.value).toBe(12);
    expect(compNode.attack.value).toBe(0);
    expect(compNode.release.value).toBe(0.25);
    expect(gainNode.gain.value).toBe(1.4);
    expect(comp.getReductionDb()).toBe(-6.4);

    // Active pipeline: source -> comp -> gain -> destination
    expect(sourceNode.connections.has(compNode)).toBe(true);
    expect(compNode.connections.has(gainNode)).toBe(true);
    expect(gainNode.connections.has(destination)).toBe(true);

    // Disable -> bypass pipeline: source -> destination
    comp.applySettings({ ...FFZ_DEFAULT_COMPRESSOR, enabled: false });
    expect(comp.isActive()).toBe(false);
    expect(sourceNode.connections.has(destination)).toBe(true);
    expect(sourceNode.connections.has(compNode)).toBe(false);

    // Detach closes AudioContext cleanly
    comp.detach();
    expect(mockCtx.close).toHaveBeenCalledTimes(1);
  });

  it("auto-resumes AudioContext if browser suspends it while video is actively playing", () => {
    const destination = { name: "destination" };
    const sourceNode = makeMockNode();
    const compNode = {
      ...makeMockNode(),
      threshold: { value: -50 },
      knee: { value: 40 },
      ratio: { value: 12 },
      attack: { value: 0 },
      release: { value: 0.25 },
      reduction: 0,
    };
    const gainNode = { ...makeMockNode(), gain: { value: 1 } };
    const listeners = new Map<string, Set<() => void>>();
    const mockCtx = {
      state: "running",
      destination,
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      }),
      removeEventListener: vi.fn((ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      }),
      createMediaElementSource: vi.fn(() => sourceNode),
      createDynamicsCompressor: vi.fn(() => compNode),
      createGain: vi.fn(() => gainNode),
    };

    const comp = new AudioCompressor({
      createContext: () => mockCtx as unknown as AudioContext,
    });
    const fakeVideoState = { paused: false, muted: false };

    comp.attach(fakeVideoState as unknown as HTMLVideoElement, {
      ...FFZ_DEFAULT_COMPRESSOR,
      enabled: true,
    });
    mockCtx.state = "suspended";
    for (const fn of listeners.get("statechange") ?? []) fn();
    expect(mockCtx.resume).toHaveBeenCalledTimes(1);

    // Must not resume when user paused the video
    fakeVideoState.paused = true;
    for (const fn of listeners.get("statechange") ?? []) fn();
    expect(mockCtx.resume).toHaveBeenCalledTimes(1);

    comp.detach();
    expect(mockCtx.removeEventListener).toHaveBeenCalledWith("statechange", expect.any(Function));
  });
});
