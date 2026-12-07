import {
  clampCompressorSettings,
  FFZ_DEFAULT_COMPRESSOR,
  type CompressorSettings,
} from "../core/types";

export interface AudioCompressorFactory {
  createContext: () => AudioContext;
}

/**
 * Web Audio dynamic range compressor & post-compressor gain control,
 * faithfully implementing FrankerFaceZ's `DynamicsCompressorNode` + `GainNode` pipeline
 * (`src/sites/shared/player.jsx`):
 *
 * - Bypass (disabled): `MediaElementAudioSourceNode -> AudioContext.destination`
 * - Active (enabled):  `MediaElementAudioSourceNode -> DynamicsCompressorNode -> GainNode -> AudioContext.destination`
 * - Exact FFZ defaults: threshold -50 dB, knee 40 dB, ratio 12, attack 0s, release 0.25s, gain 1.0 (100%).
 * - Lazily creates the AudioContext ONLY when first enabled, so normal uncompressed playback
 *   has zero Web Audio overhead or autoplay-policy friction.
 */
export class AudioCompressor {
  private readonly factory: AudioCompressorFactory;
  private video: HTMLVideoElement | null = null;
  private settings: CompressorSettings = { ...FFZ_DEFAULT_COMPRESSOR };

  private ctx: AudioContext | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private gainNode: GainNode | null = null;
  private routedThroughCompressor = false;
  private ctxStateChangeHandler: (() => void) | null = null;

  constructor(factory?: AudioCompressorFactory) {
    this.factory = factory ?? {
      createContext: () => new AudioContext(),
    };
  }

  public static isSupported(): boolean {
    return (
      typeof AudioContext !== "undefined" &&
      typeof DynamicsCompressorNode !== "undefined"
    );
  }

  /**
   * Attaches to a `<video>` element. If compressor is enabled in settings,
   * attempts to initialize the Web Audio graph (auto-resuming on user interaction if suspended).
   */
  public attach(video: HTMLVideoElement, settings: CompressorSettings): void {
    if (this.video !== video) {
      this.detach();
      this.video = video;
    }
    this.applySettings(settings);
  }

  public applySettings(next: CompressorSettings): boolean {
    this.settings = clampCompressorSettings(next);

    if (!this.video || !AudioCompressor.isSupported()) {
      return false;
    }

    if (!this.settings.enabled) {
      // If graph was never created, do nothing (zero overhead!)
      if (!this.ctx) return false;
      this.routeBypass();
      return false;
    }

    // Enabled -> ensure graph exists and route through compressor + gain
    if (!this.ensureGraph()) {
      return false;
    }

    this.syncNodeParameters();
    this.routeCompressed();
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return true;
  }

  public isActive(): boolean {
    return Boolean(this.settings.enabled && this.routedThroughCompressor && this.ctx);
  }

  public getReductionDb(): number {
    if (!this.isActive() || !this.compressor) return 0;
    const red = this.compressor.reduction;
    return typeof red === "number" && Number.isFinite(red)
      ? Math.round(red * 10) / 10
      : 0;
  }

  public getSettings(): CompressorSettings {
    return { ...this.settings };
  }

  public resumeIfNeeded(): void {
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  public detach(): void {
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        // ignore
      }
      this.source = null;
    }
    if (this.compressor) {
      try {
        this.compressor.disconnect();
      } catch {
        // ignore
      }
      this.compressor = null;
    }
    if (this.gainNode) {
      try {
        this.gainNode.disconnect();
      } catch {
        // ignore
      }
      this.gainNode = null;
    }
    if (this.ctx) {
      if (this.ctxStateChangeHandler && typeof this.ctx.removeEventListener === "function") {
        try {
          this.ctx.removeEventListener("statechange", this.ctxStateChangeHandler);
        } catch {
          // ignore
        }
      }
      this.ctxStateChangeHandler = null;
      try {
        void this.ctx.close();
      } catch {
        // ignore
      }
      this.ctx = null;
    }
    this.routedThroughCompressor = false;
    this.video = null;
  }

  private ensureGraph(): boolean {
    if (this.ctx && this.source && this.compressor && this.gainNode) {
      return true;
    }
    if (!this.video) return false;

    try {
      const ctx = this.factory.createContext();
      const source = ctx.createMediaElementSource(this.video);
      const compressor = ctx.createDynamicsCompressor();
      const gainNode = ctx.createGain();

      // Default safe connection before switching routing
      source.connect(ctx.destination);

      this.ctx = ctx;
      this.source = source;
      this.compressor = compressor;
      this.gainNode = gainNode;
      this.routedThroughCompressor = false;

      if (typeof ctx.addEventListener === "function") {
        this.ctxStateChangeHandler = () => {
          const state = ctx.state as string;
          if (
            (state === "suspended" || state === "interrupted") &&
            this.video &&
            !this.video.paused &&
            !this.video.muted
          ) {
            ctx.resume().catch(() => {});
          }
        };
        ctx.addEventListener("statechange", this.ctxStateChangeHandler);
      }
      return true;
    } catch {
      this.detach();
      return false;
    }
  }

  private syncNodeParameters(): void {
    if (!this.compressor || !this.gainNode) return;
    this.compressor.threshold.value = this.settings.threshold;
    this.compressor.knee.value = this.settings.knee;
    this.compressor.ratio.value = this.settings.ratio;
    this.compressor.attack.value = this.settings.attack;
    this.compressor.release.value = this.settings.release;
    this.gainNode.gain.value = this.settings.gain;
  }

  private routeCompressed(): void {
    if (!this.ctx || !this.source || !this.compressor || !this.gainNode) return;
    if (this.routedThroughCompressor) return;

    try {
      this.source.disconnect();
    } catch {
      // ignore
    }
    try {
      this.compressor.disconnect();
    } catch {
      // ignore
    }
    try {
      this.gainNode.disconnect();
    } catch {
      // ignore
    }

    this.source.connect(this.compressor);
    this.compressor.connect(this.gainNode);
    this.gainNode.connect(this.ctx.destination);
    this.routedThroughCompressor = true;
  }

  private routeBypass(): void {
    if (!this.ctx || !this.source || !this.compressor || !this.gainNode) return;
    if (!this.routedThroughCompressor) return;

    try {
      this.source.disconnect();
    } catch {
      // ignore
    }
    try {
      this.compressor.disconnect();
    } catch {
      // ignore
    }
    try {
      this.gainNode.disconnect();
    } catch {
      // ignore
    }

    this.source.connect(this.ctx.destination);
    this.routedThroughCompressor = false;
  }
}

/**
 * Optionally reads user's existing FrankerFaceZ compressor settings from `window.FrankerFaceZ`
 * if FFZ is installed on Twitch, without modifying FFZ state.
 */
export function readFfzCompressorPreset(): Partial<CompressorSettings> | null {
  try {
    const ffz = (window as unknown as {
      FrankerFaceZ?: { get?: () => { settings?: { get?: (key: string) => unknown } } };
    }).FrankerFaceZ?.get?.();
    const get = ffz?.settings?.get?.bind(ffz.settings);
    if (!get) return null;

    const patch: Partial<CompressorSettings> = {};
    const threshold = get("player.compressor.threshold");
    const knee = get("player.compressor.knee");
    const ratio = get("player.compressor.ratio");
    const attack = get("player.compressor.attack");
    const release = get("player.compressor.release");
    const gainDefault = get("player.gain.default");

    if (typeof threshold === "number") patch.threshold = threshold;
    if (typeof knee === "number") patch.knee = knee;
    if (typeof ratio === "number") patch.ratio = ratio;
    if (typeof attack === "number") patch.attack = attack;
    if (typeof release === "number") patch.release = release;
    if (typeof gainDefault === "number" && gainDefault > 0) patch.gain = gainDefault;

    return Object.keys(patch).length > 0 ? patch : null;
  } catch {
    return null;
  }
}
