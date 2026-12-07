export const OUR_VIDEO_ATTR = "data-thp-video";
export const OUR_ROOT_ATTR = "data-thp-root";

interface NativePlayerInstanceLike {
  pause?: () => void;
  play?: () => void;
  setMuted?: (muted: boolean) => void;
  getMuted?: () => boolean;
  getVolume?: () => number;
  setVolume?: (volume: number) => void;
  getHTMLVideoElement?: () => HTMLVideoElement | null;
}

interface GuardedVideoRecord {
  video: HTMLVideoElement;
  originalPlayDescriptor: PropertyDescriptor | undefined;
  wasMuted: boolean;
  onPlayAttempt: () => void;
}

const STYLE_ELEMENT_ID = "thp-native-guard-styles";
const NATIVE_HIDDEN_ATTR = "data-thp-native-hidden";
const OVERLAY_PASSTHROUGH_ATTR = "data-thp-overlay-passthrough";
const EXTENSION_LAYER_ATTR = "data-thp-extension-layer";

const EXTENSION_NODE_SELECTOR =
  '.extensions-video-overlay-size-container, .extensions-dock__layout, .extensions-notifications, [class*="extensions-video-overlay"], [class*="extensions-dock"], iframe.extension-view__iframe, iframe[src*="ext-twitch.tv"]';

/**
 * Returns true if `el` is (or contains) Twitch's live Extensions overlay/dock subtree
 * (e.g. Path of Exile Armory Extension, Hearthstone Deck Tracker, Video Component widgets).
 */
export function isTwitchExtensionElement(el: Element): boolean {
  return Boolean(
    el.matches(EXTENSION_NODE_SELECTOR) ||
      el.matches(".video-size.passthrough-events") ||
      el.querySelector(EXTENSION_NODE_SELECTOR)
  );
}

function ensureGuardStyles(): void {
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `
    video[${NATIVE_HIDDEN_ATTR}="true"] {
      display: none !important;
      visibility: hidden !important;
      opacity: 0 !important;
      pointer-events: none !important;
    }
    [${NATIVE_HIDDEN_ATTR}="true"]:not(video) {
      opacity: 0 !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }
    [${OVERLAY_PASSTHROUGH_ATTR}="true"] {
      pointer-events: none !important;
    }
    [${EXTENSION_LAYER_ATTR}="true"] {
      z-index: 20 !important;
      pointer-events: none !important;
    }
    [${EXTENSION_LAYER_ATTR}="true"] .extensions-dock__layout {
      z-index: 2 !important;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

/**
 * Safely finds Twitch's native `mediaPlayerInstance` via React fiber without modifying React state.
 */
export function findNativeMediaPlayerInstance(
  video: HTMLVideoElement
): NativePlayerInstanceLike | null {
  let node: HTMLElement | null = video;
  let fiber: Record<string, unknown> | null = null;

  for (let depth = 0; node && depth < 20; depth += 1) {
    const fiberKey = Object.keys(node).find(
      (k) =>
        (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) &&
        k !== "__reactFiber$twitchHlsPlayer"
    );
    if (fiberKey) {
      const candidate = (node as unknown as Record<string, unknown>)[fiberKey];
      if (candidate && typeof candidate === "object") {
        fiber = candidate as Record<string, unknown>;
        break;
      }
    }
    node = node.parentElement;
  }

  let steps = 0;
  while (fiber && steps < 120) {
    steps += 1;
    const stateNode = fiber.stateNode as Record<string, unknown> | undefined;
    const props =
      stateNode && typeof stateNode === "object" && stateNode.props && typeof stateNode.props === "object"
        ? (stateNode.props as Record<string, unknown>)
        : (fiber.memoizedProps as Record<string, unknown> | undefined);

    if (props && "mediaPlayerInstance" in props) {
      const mpi = props.mediaPlayerInstance as Record<string, unknown> | null | undefined;
      if (mpi && typeof mpi === "object") {
        const candidates = [
          mpi.playerInstance,
          mpi,
          mpi.core,
          (mpi.playerInstance as Record<string, unknown> | undefined)?.core,
        ];
        for (const c of candidates) {
          if (c && typeof c === "object" && typeof (c as NativePlayerInstanceLike).pause === "function") {
            return c as NativePlayerInstanceLike;
          }
        }
      }
    }

    fiber = (fiber.return as Record<string, unknown> | null) ?? null;
  }

  return null;
}

/**
 * Finds the Twitch video player container suitable for mounting our light-DOM `<video>` + HUD.
 */
export function findTwitchPlayerContainer(): HTMLElement | null {
  const selectors = [
    ".video-player__container",
    '[data-a-target="video-player"]',
    ".channel-root__player .video-player",
  ];

  for (const sel of selectors) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el && el.isConnected) {
      const rect = el.getBoundingClientRect();
      if (rect.width >= 160 && rect.height >= 90) {
        return el;
      }
    }
  }

  const nativeVideo = findNativeTwitchVideo();
  if (nativeVideo?.parentElement) {
    return nativeVideo.parentElement;
  }

  // Fallback even if layout hasn't sized yet during initial render
  for (const sel of selectors) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el && el.isConnected) return el;
  }

  return null;
}

export function findNativeTwitchVideo(root: ParentNode = document): HTMLVideoElement | null {
  const videos = Array.from(root.querySelectorAll<HTMLVideoElement>("video")).filter(
    (v) => !v.hasAttribute(OUR_VIDEO_ATTR)
  );
  if (videos.length === 0) return null;
  if (videos.length === 1) return videos[0];

  // Prefer the one inside `.video-player__container` or largest
  const inPlayer = videos.find((v) => v.closest(".video-player__container, [data-a-target='video-player']"));
  if (inPlayer) return inPlayer;

  return videos.sort((a, b) => {
    const ar = a.getBoundingClientRect();
    const br = b.getBoundingClientRect();
    return br.width * br.height - ar.width * ar.height;
  })[0];
}

/**
 * Cleanly suppresses Twitch's native `<video>` and player overlay while our HLS engine is active:
 * - Pauses Amazon IVS via its React `mediaPlayerInstance.pause()` so IVS stops downloading
 *   duplicate segments & playlists!
 * - Hides native `<video>` with `display: none` (`getClientRects().length === 0`) so
 *   `twitch-anti-spoiler-extension` unambiguously selects our `<video>`.
 * - Never removes Twitch's React nodes from the DOM (so React, FFZ, 7TV, and channel points never crash).
 * - Cleanly restores everything when switching to VOD/clip or toggling off our engine.
 */
export class NativePlayerGuard {
  private active = false;
  private container: HTMLElement | null = null;
  private guardedVideos = new Map<HTMLVideoElement, GuardedVideoRecord>();
  private hiddenOverlays = new Set<HTMLElement>();
  private passthroughOverlays = new Set<HTMLElement>();
  private extensionLayers = new Set<HTMLElement>();
  private observer: MutationObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private enforceTimer: ReturnType<typeof setInterval> | null = null;
  private hasSyncedExtensionSize = false;

  public engage(container: HTMLElement): void {
    ensureGuardStyles();
    this.container = container;
    this.active = true;
    this.hasSyncedExtensionSize = false;

    this.suppressAllNativeElements();

    if (this.observer) {
      this.observer.disconnect();
    }
    this.observer = new MutationObserver(() => {
      if (this.active) {
        this.suppressAllNativeElements();
      }
    });
    this.observer.observe(container, { childList: true, subtree: true });

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
    }
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.active) {
          this.syncTwitchExtensionsLayout(true);
        }
      });
      this.resizeObserver.observe(container);
    }

    if (this.enforceTimer === null) {
      this.enforceTimer = setInterval(() => {
        // Avoid periodic DOM queries + React fiber walks while the tab is hidden;
        // MutationObserver and video play/playing hooks still intercept any native activity.
        if (this.active && (typeof document === "undefined" || !document.hidden)) {
          this.suppressAllNativeElements();
        }
      }, 1000);
    }
  }

  public disengage(resumeNative = false): void {
    this.active = false;
    this.hasSyncedExtensionSize = false;

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.enforceTimer !== null) {
      clearInterval(this.enforceTimer);
      this.enforceTimer = null;
    }

    for (const [video, rec] of this.guardedVideos.entries()) {
      video.removeEventListener("play", rec.onPlayAttempt);
      video.removeEventListener("playing", rec.onPlayAttempt);
      video.removeEventListener("loadeddata", rec.onPlayAttempt);
      video.removeAttribute(NATIVE_HIDDEN_ATTR);

      try {
        if (rec.originalPlayDescriptor) {
          Object.defineProperty(video, "play", rec.originalPlayDescriptor);
        } else {
          delete (video as unknown as Record<string, unknown>).play;
        }
      } catch {
        // ignore
      }

      // Always restore mute state so VODs/Clips don't start silently muted
      try {
        video.muted = rec.wasMuted;
        const mpi = findNativeMediaPlayerInstance(video);
        mpi?.setMuted?.(rec.wasMuted);
        if (resumeNative) {
          if (mpi?.play) {
            mpi.play();
          } else {
            video.play().catch(() => {});
          }
        }
      } catch {
        // ignore
      }
    }
    this.guardedVideos.clear();

    for (const overlay of this.hiddenOverlays) {
      overlay.removeAttribute(NATIVE_HIDDEN_ATTR);
    }
    this.hiddenOverlays.clear();
    for (const overlay of this.passthroughOverlays) {
      overlay.removeAttribute(OVERLAY_PASSTHROUGH_ATTR);
    }
    this.passthroughOverlays.clear();
    for (const layer of this.extensionLayers) {
      layer.removeAttribute(EXTENSION_LAYER_ATTR);
    }
    this.extensionLayers.clear();
    this.container = null;
  }

  public triggerNativeTheaterMode(): boolean {
    // Primary method (proven on live Twitch, matches FFZ TheatreHost):
    // Walk Twitch's React fiber above `.video-player__container` to invoke
    // `enableTheatreMode` / `disableTheatreMode` or `toggleTheatreMode` directly!
    // This works 100% reliably even when Twitch's native player controls aren't hovered/mounted.
    const fiberCtrl = this.findTheatreModeFiberController();
    if (fiberCtrl) {
      try {
        if (fiberCtrl.toggle) {
          fiberCtrl.toggle();
          return true;
        }
        if (fiberCtrl.isEnabled && fiberCtrl.disable) {
          fiberCtrl.disable();
          return true;
        }
        if (!fiberCtrl.isEnabled && fiberCtrl.enable) {
          fiberCtrl.enable();
          return true;
        }
      } catch {
        // fall through to DOM click fallback
      }
    }

    // Fallback: click native button if present in DOM
    const selectors = [
      '[data-a-target="player-theatre-mode-button"]',
      'button[aria-label*="Theatre" i]',
      'button[aria-label*="Theater" i]',
      'button[aria-label*="Театр" i]',
    ];
    for (const sel of selectors) {
      const btn = document.querySelector<HTMLButtonElement>(sel);
      if (btn) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  public isTheaterModeActive(): boolean {
    const fiberCtrl = this.findTheatreModeFiberController();
    if (fiberCtrl && typeof fiberCtrl.isEnabled === "boolean") {
      return fiberCtrl.isEnabled;
    }
    return Boolean(
      document.querySelector(
        ".channel-root--watch-chat-theatre, .video-player--theatre, [data-a-target='player-theatre-mode-button'][aria-pressed='true']"
      )
    );
  }

  public triggerNativeClip(): boolean {
    const selectors = [
      '[data-a-target="player-clip-button"]',
      '[data-a-target="ffz-player-clip-button"]',
      'button[aria-label*="Clip" i]',
      'button[aria-label*="Клип" i]',
    ];
    for (const sel of selectors) {
      const candidates = Array.from(document.querySelectorAll<HTMLButtonElement>(sel));
      const btn = candidates.find(
        (b) => !b.disabled && !b.closest(`[${OUR_ROOT_ATTR}]`)
      );
      if (btn) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  private findTheatreModeFiberController(): {
    isEnabled: boolean;
    enable?: () => void;
    disable?: () => void;
    toggle?: () => void;
  } | null {
    const startEl =
      this.container ??
      findTwitchPlayerContainer() ??
      document.querySelector<HTMLElement>(".channel-root, main, #root");
    if (!startEl) return null;

    let el: HTMLElement | null = startEl;
    let fiber: Record<string, unknown> | null = null;

    for (let i = 0; el && i < 20; i++) {
      const key = Object.keys(el).find(
        (k) =>
          (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) &&
          k !== "__reactFiber$twitchHlsPlayer"
      );
      if (key) {
        const candidate = (el as unknown as Record<string, unknown>)[key];
        if (candidate && typeof candidate === "object") {
          fiber = candidate as Record<string, unknown>;
          break;
        }
      }
      el = el.parentElement;
    }

    let steps = 0;
    while (fiber && steps < 200) {
      steps += 1;
      const sn = fiber.stateNode as Record<string, unknown> | null | undefined;
      const props = (fiber.memoizedProps ?? (sn && typeof sn === "object" ? sn.props : null)) as
        | Record<string, unknown>
        | null
        | undefined;

      if (sn && typeof sn === "object" && typeof sn.toggleTheatreMode === "function") {
        const snProps = sn.props as Record<string, unknown> | undefined;
        return {
          isEnabled: Boolean(snProps?.theatreModeEnabled ?? snProps?.isTheatreMode),
          toggle: () => (sn.toggleTheatreMode as () => void).call(sn),
        };
      }

      if (props && typeof props === "object") {
        const enable =
          typeof props.enableTheatreMode === "function"
            ? (props.enableTheatreMode as () => void)
            : typeof props.onTheatreModeEnabled === "function"
              ? (props.onTheatreModeEnabled as () => void)
              : undefined;
        const disable =
          typeof props.disableTheatreMode === "function"
            ? (props.disableTheatreMode as () => void)
            : typeof props.onTheatreModeDisabled === "function"
              ? (props.onTheatreModeDisabled as () => void)
              : undefined;
        const toggle =
          typeof props.toggleTheatreMode === "function"
            ? (props.toggleTheatreMode as () => void)
            : typeof props.onToggleTheatreMode === "function"
              ? (props.onToggleTheatreMode as () => void)
              : undefined;

        if (toggle || (enable && disable)) {
          return {
            isEnabled: Boolean(props.theatreModeEnabled ?? props.isTheatreMode),
            enable,
            disable,
            toggle,
          };
        }
      }

      fiber = (fiber.return as Record<string, unknown> | null) ?? null;
    }

    return null;
  }

  private suppressAllNativeElements(): void {
    const root = this.container ?? document;
    const nativeVideos = Array.from(root.querySelectorAll<HTMLVideoElement>("video")).filter(
      (v) => !v.hasAttribute(OUR_VIDEO_ATTR)
    );

    for (const video of nativeVideos) {
      this.suppressVideo(video);
    }

    if (this.container) {
      // Keep `.video-player__overlay` itself visible so Twitch Extensions inside it remain
      // visible and interactive, while hiding only Twitch's native player controls/click layers.
      // Using `data-thp-*` attributes ensures React className re-renders never wipe our rules.
      const overlayRoots = this.container.querySelectorAll<HTMLElement>(".video-player__overlay");
      for (const overlayRoot of overlayRoots) {
        if (overlayRoot.closest(`[${OUR_ROOT_ATTR}]`)) continue;
        overlayRoot.removeAttribute(NATIVE_HIDDEN_ATTR);
        if (overlayRoot.getAttribute(OVERLAY_PASSTHROUGH_ATTR) !== "true") {
          overlayRoot.setAttribute(OVERLAY_PASSTHROUGH_ATTR, "true");
          this.passthroughOverlays.add(overlayRoot);
        }

        for (const child of Array.from(overlayRoot.children)) {
          if (!(child instanceof HTMLElement)) continue;
          if (child.closest(`[${OUR_ROOT_ATTR}]`)) continue;

          if (isTwitchExtensionElement(child)) {
            if (child.hasAttribute(NATIVE_HIDDEN_ATTR)) {
              child.removeAttribute(NATIVE_HIDDEN_ATTR);
              this.hiddenOverlays.delete(child);
            }
            // Lift the single `.video-size.passthrough-events` wrapper as one stacking context
            // (`z-index: 20`) so Twitch's internal dock-above-iframe order stays intact!
            const videoSizeLayer = child.matches(".video-size.passthrough-events")
              ? child
              : child.querySelector<HTMLElement>(".video-size.passthrough-events");
            const layerTargets = videoSizeLayer
              ? [videoSizeLayer]
              : Array.from(
                  child.querySelectorAll<HTMLElement>(
                    ".extensions-video-overlay-size-container, .extensions-dock__layout, .extensions-notifications"
                  )
                );
            for (const layer of layerTargets) {
              if (layer.getAttribute(EXTENSION_LAYER_ATTR) !== "true") {
                layer.setAttribute(EXTENSION_LAYER_ATTR, "true");
                this.extensionLayers.add(layer);
              }
            }
          } else if (child.getAttribute(NATIVE_HIDDEN_ATTR) !== "true") {
            child.setAttribute(NATIVE_HIDDEN_ATTR, "true");
            this.hiddenOverlays.add(child);
          }
        }
      }

      // Also hide any native overlay backgrounds or click handlers outside `.video-player__overlay`
      const strayNativeOverlays = this.container.querySelectorAll<HTMLElement>(
        ".player-overlay-background, [data-a-target='player-overlay-click-handler']"
      );
      for (const el of strayNativeOverlays) {
        if (el.closest(`[${OUR_ROOT_ATTR}]`) || isTwitchExtensionElement(el)) continue;
        if (el.getAttribute(NATIVE_HIDDEN_ATTR) !== "true") {
          el.setAttribute(NATIVE_HIDDEN_ATTR, "true");
          this.hiddenOverlays.add(el);
        }
      }

      this.syncTwitchExtensionsLayout(false);
    }
  }

  /**
   * Triggers Twitch's Extension host `handleResize()` so `.extensions-video-overlay-size-container`
   * receives the real player dimensions even though the native `<video>` is paused/hidden.
   */
  private syncTwitchExtensionsLayout(force: boolean): void {
    if (!this.container) return;
    const extEl = this.container.querySelector<HTMLElement>(
      ".extensions-video-overlay-size-container, .video-size.passthrough-events"
    );
    if (!extEl) return;

    const needsInitialSync =
      !this.hasSyncedExtensionSize ||
      extEl.style.width === "0px" ||
      extEl.style.height === "0px";
    if (!force && !needsInitialSync) return;

    const fiberKey = Object.keys(extEl).find(
      (k) =>
        (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) &&
        k !== "__reactFiber$twitchHlsPlayer"
    );
    if (!fiberKey) return;

    let fiber = (extEl as unknown as Record<string, unknown>)[fiberKey] as
      | Record<string, unknown>
      | null
      | undefined;

    for (let steps = 0; fiber && steps < 25; steps += 1) {
      const sn = fiber.stateNode as Record<string, unknown> | null | undefined;
      if (
        sn &&
        typeof sn === "object" &&
        typeof sn.handleResize === "function" &&
        typeof sn.getPlayerDimensions === "function"
      ) {
        try {
          (sn.handleResize as () => void).call(sn);
          this.hasSyncedExtensionSize = true;
        } catch {
          // ignore
        }
        return;
      }
      fiber = (fiber.return as Record<string, unknown> | null) ?? null;
    }
  }

  private suppressVideo(video: HTMLVideoElement): void {
    if (!this.guardedVideos.has(video)) {
      const originalPlayDescriptor = Object.getOwnPropertyDescriptor(video, "play");
      const wasMuted = video.muted;

      const onPlayAttempt = () => {
        if (!this.active) return;
        this.pauseNativeVideo(video);
      };

      try {
        Object.defineProperty(video, "play", {
          configurable: true,
          writable: true,
          value: () => {
            if (this.active) {
              this.pauseNativeVideo(video);
              return Promise.resolve();
            }
            return HTMLMediaElement.prototype.play.call(video);
          },
        });
      } catch {
        // ignore if non-configurable
      }

      video.addEventListener("play", onPlayAttempt);
      video.addEventListener("playing", onPlayAttempt);
      video.addEventListener("loadeddata", onPlayAttempt);

      this.guardedVideos.set(video, {
        video,
        originalPlayDescriptor,
        wasMuted,
        onPlayAttempt,
      });
    }

    video.setAttribute(NATIVE_HIDDEN_ATTR, "true");
    this.pauseNativeVideo(video);
  }

  private pauseNativeVideo(video: HTMLVideoElement): void {
    try {
      const mpi = findNativeMediaPlayerInstance(video);
      if (mpi) {
        mpi.setMuted?.(true);
        mpi.pause?.();
      }
    } catch {
      // ignore
    }

    try {
      video.muted = true;
      if (!video.paused) {
        video.pause();
      }
    } catch {
      // ignore
    }
  }
}
