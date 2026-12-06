import { resolveControllableLatencySec } from "../core/latency";
import {
  FFZ_DEFAULT_COMPRESSOR,
  type CompressorSettings,
  type ExtensionSettings,
  type PlayerTelemetry,
  type QualityOption,
  type QualityPreference,
} from "../core/types";
import { OUR_ROOT_ATTR, OUR_VIDEO_ATTR } from "./native-player-guard";

export interface PlayerUiActions {
  onTogglePlayPause: () => void;
  onSnapToLive: () => void;
  onSeekDvr: (targetSec: number) => void;
  onSeekRelativeDvr: (deltaSec: number) => void;
  onVolumeChange: (volume: number, muted: boolean) => void;
  onLatencyChange: (targetLatencySec: number) => void;
  onCompressorChange: (patch: Partial<CompressorSettings>) => void;
  onSwitchNode: () => void;
  onResetPlayer: () => void;
  onClip: () => void;
  onSelectQuality: (index: number, preference?: QualityPreference) => void;
  onToggleEngine: (enabled: boolean) => void;
  onToggleTheater: () => void;
  onToggleFullscreen: () => void;
  isTheaterActive: () => boolean;
  onUserInteraction: () => void;
}

const UI_STYLE_ID = "thp-player-ui-styles";

const SVG_PLAY = `<svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor"><path d="M5 17.066V2.934a.5.5 0 0 1 .777-.416L17 10 5.777 17.482A.5.5 0 0 1 5 17.066z"/></svg>`;
const SVG_PAUSE = `<svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor"><path d="M5 3h3.5v14H5V3zm6.5 0H15v14h-3.5V3z"/></svg>`;
const SVG_VOL_ON = `<svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor"><path d="M5 7H2v6h3l5 4V3L5 7zm8.5 3a3.5 3.5 0 0 0-1.9-3.1v6.2A3.5 3.5 0 0 0 13.5 10zm-1.9-6.6v1.8a5.5 5.5 0 0 1 0 9.6v1.8a7.3 7.3 0 0 0 0-13.2z"/></svg>`;
const SVG_VOL_MUTE = `<svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor"><path d="M5 7H2v6h3l5 4V3L5 7zm11.4 3 2.3-2.3-1.4-1.4L15 8.6l-2.3-2.3-1.4 1.4 2.3 2.3-2.3 2.3 1.4 1.4 2.3-2.3 2.3 2.3 1.4-1.4L16.4 10z"/></svg>`;
// FFZ Audio Compressor waveform icon
const SVG_COMPRESSOR = `<svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor"><rect x="2" y="7" width="2.4" height="6" rx="1"/><rect x="6" y="4" width="2.4" height="12" rx="1"/><rect x="10" y="6" width="2.4" height="8" rx="1"/><rect x="14" y="3" width="2.4" height="14" rx="1"/></svg>`;
// Twitch Clip clapperboard icon
const SVG_CLIP = `<svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor"><path d="M14.594 4.495 14.07 2.53l-1.93.518.524 1.964-1.93.517-.524-1.964-1.93.517.523 1.964-1.93.517-.523-1.964-1.93.517.523 1.964-1.35.362.518 1.931L16.51 5.95l-.518-1.932-1.398.477zM3 9v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9H3zm2 2h10v5H5v-5z"/></svg>`;
// Twitch Settings gear icon (clean symmetric 24x24 Feather/Lucide gear)
const SVG_GEAR = `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`;
// Twitch Theater Mode icon
const SVG_THEATER = `<svg viewBox="0 0 20 20" width="19" height="19" fill="currentColor"><path fill-rule="evenodd" d="M2 4a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4zm2 1v10h12V5H4zm8 2h2v6h-2V7z" clip-rule="evenodd"/></svg>`;
// FFZ Reset Player / Switch Node icon
const SVG_RESET = `<svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor"><path d="M16.5 9.5A6.5 6.5 0 0 0 5.1 5.3L3.5 3.7V8h4.3L6.2 6.4A4.8 4.8 0 0 1 14.8 9.5h1.7zM3.5 10.5a6.5 6.5 0 0 0 11.4 4.2l1.6 1.6V12h-4.3l1.6 1.6a4.8 4.8 0 0 1-8.6-3.1H3.5z"/></svg>`;
// FFZ Picture-in-Picture icon
const SVG_PIP = `<svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor"><path fill-rule="evenodd" d="M2 4a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4zm2 1v10h12V5H4zm6 5h5v4h-5v-4z" clip-rule="evenodd"/></svg>`;
const SVG_FULLSCREEN = `<svg viewBox="0 0 20 20" width="19" height="19" fill="currentColor"><path d="M3 3h5v2H5v3H3V3zm9 0h5v5h-2V5h-3V3zM3 12h2v3h3v2H3v-5zm12 3v-3h2v5h-5v-2h3z"/></svg>`;

function ensureUiStyles(): void {
  if (document.getElementById(UI_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = UI_STYLE_ID;
  style.textContent = `
    .thp-root {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      z-index: auto;
      background: transparent;
      pointer-events: none;
      overflow: hidden;
      user-select: none;
      font-family: Inter, Roobert, "Helvetica Neue", Helvetica, Arial, sans-serif;
      color: #efeff1;
    }
    .thp-video {
      position: absolute;
      inset: 0;
      display: block;
      width: 100%;
      height: 100%;
      object-fit: contain;
      background: #000;
      z-index: 1;
      pointer-events: none;
    }
    .thp-freeze-frame {
      position: absolute;
      inset: 0;
      display: block;
      width: 100%;
      height: 100%;
      object-fit: contain;
      z-index: 2;
      pointer-events: none;
      opacity: 0;
      transition: opacity 0.16s ease;
    }
    .thp-freeze-frame.visible {
      opacity: 1;
    }
    .thp-click-layer {
      position: absolute;
      inset: 0;
      z-index: 3;
      cursor: pointer;
      pointer-events: auto;
    }
    .thp-root.thp-idle .thp-click-layer {
      cursor: none;
    }
    .thp-spinner {
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      width: 44px;
      height: 44px;
      border: 3px solid rgba(255, 255, 255, 0.2);
      border-top-color: #9146ff;
      border-radius: 50%;
      animation: thp-spin 0.75s linear infinite;
      z-index: 4;
      pointer-events: none;
      opacity: 0;
      transition: opacity 0.15s ease;
    }
    .thp-spinner.visible {
      opacity: 1;
    }
    .thp-unmute-banner {
      position: absolute;
      top: 14px;
      left: 14px;
      z-index: 55;
      display: none;
      align-items: center;
      gap: 7px;
      height: 34px;
      padding: 0 13px;
      border: 1px solid rgba(255, 255, 255, 0.22);
      border-radius: 6px;
      background: rgba(14, 14, 16, 0.88);
      color: #fff;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      pointer-events: auto;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.55);
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    .thp-unmute-banner.visible {
      display: inline-flex;
    }
    .thp-unmute-banner:hover {
      background: #9146ff;
      border-color: #a970ff;
    }
    @keyframes thp-spin {
      to { transform: translate(-50%, -50%) rotate(360deg); }
    }
    @keyframes thp-btn-rotate {
      from { transform: rotate(0deg); }
      to { transform: rotate(-360deg); }
    }
    .thp-btn.thp-spinning svg {
      animation: thp-btn-rotate 0.55s ease;
    }
    /* Bottom HUD wrapper: 2 rows matching Twitch's native DVR + controls layout */
    .thp-hud {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 50;
      pointer-events: auto;
      padding: 28px 12px 8px;
      background: linear-gradient(to top, rgba(0, 0, 0, 0.92) 0%, rgba(0, 0, 0, 0.55) 65%, transparent 100%);
      display: flex;
      flex-direction: column;
      gap: 6px;
      opacity: 1;
      transition: opacity 0.18s ease;
    }
    .thp-root.thp-idle .thp-hud {
      opacity: 0;
      pointer-events: none;
    }
    /* Top row: uptime + В ЭФИРЕ + full-width purple DVR seekbar (ONLY shown when DVR archive exists!) */
    .thp-timeline-section {
      display: none;
      flex-direction: column;
      gap: 4px;
      width: 100%;
    }
    .thp-timeline-section.available {
      display: flex;
    }
    .thp-timeline-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 2px;
    }
    .thp-time-display {
      font-size: 12px;
      font-weight: 600;
      color: #efeff1;
      font-variant-numeric: tabular-nums;
      text-shadow: 0 1px 2px rgba(0, 0, 0, 0.8);
    }
    .thp-live-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 7px;
      border: none;
      border-radius: 4px;
      background: #eb0400;
      color: #fff;
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.3px;
      text-transform: uppercase;
      cursor: pointer;
      transition: background 0.14s ease, transform 0.1s ease;
    }
    .thp-live-badge:hover {
      background: #ff2622;
    }
    .thp-live-badge.dvr-behind {
      background: rgba(31, 31, 35, 0.92);
      border: 1px solid rgba(255, 255, 255, 0.25);
      color: #efeff1;
    }
    .thp-live-badge.dvr-behind:hover {
      background: #eb0400;
      border-color: #eb0400;
      color: #fff;
    }
    .thp-live-badge-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #eb0400;
      display: none;
    }
    .thp-live-badge.dvr-behind .thp-live-badge-dot {
      display: inline-block;
    }
    .thp-seekbar-wrap {
      position: relative;
      height: 14px;
      display: flex;
      align-items: center;
      cursor: pointer;
    }
    .thp-seekbar-wrap.readonly {
      cursor: default;
    }
    .thp-seekbar-track {
      position: relative;
      width: 100%;
      height: 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.25);
      transition: height 0.12s ease;
    }
    .thp-seekbar-wrap:not(.readonly):hover .thp-seekbar-track {
      height: 6px;
    }
    .thp-seekbar-fill {
      position: absolute;
      left: 0;
      top: 0;
      bottom: 0;
      width: 100%;
      border-radius: 999px;
      background: #a970ff;
    }
    .thp-seekbar-thumb {
      position: absolute;
      top: 50%;
      left: 100%;
      width: 13px;
      height: 13px;
      border-radius: 50%;
      background: #fff;
      box-shadow: 0 0 4px rgba(0, 0, 0, 0.7);
      transform: translate(-50%, -50%) scale(1);
      transition: transform 0.12s ease;
      pointer-events: none;
    }
    .thp-seekbar-wrap:not(.readonly):hover .thp-seekbar-thumb,
    .thp-seekbar-wrap.dragging .thp-seekbar-thumb {
      transform: translate(-50%, -50%) scale(1.18);
    }
    .thp-seek-tooltip {
      position: absolute;
      bottom: 20px;
      transform: translateX(-50%);
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(14, 14, 16, 0.92);
      color: #fff;
      font-size: 12.5px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      pointer-events: none;
      opacity: 0;
      transition: opacity 0.08s ease;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.6);
    }
    .thp-seek-tooltip.visible {
      opacity: 1;
    }
    /* Bottom row: controls matching user's exact screenshot */
    .thp-controls {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      height: 32px;
    }
    .thp-group {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
    }
    .thp-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      height: 30px;
      min-width: 30px;
      padding: 0 5px;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: #efeff1;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.12s ease, color 0.12s ease;
      white-space: nowrap;
    }
    .thp-btn:hover {
      background: rgba(255, 255, 255, 0.16);
    }
    .thp-btn:active {
      background: rgba(255, 255, 255, 0.24);
    }
    .thp-btn:disabled {
      opacity: 0.4;
      cursor: default;
    }
    .thp-btn.thp-btn-active {
      color: #00e68a;
      background: rgba(0, 230, 138, 0.16);
    }
    .thp-btn.thp-btn-active:hover {
      background: rgba(0, 230, 138, 0.28);
    }
    .thp-btn.thp-btn-open {
      color: #bf94ff;
      background: rgba(145, 70, 255, 0.24);
    }
    .thp-btn.thp-btn-open:hover {
      background: rgba(145, 70, 255, 0.34);
    }
    .thp-btn[data-thp-btn="settings"] svg {
      transition: transform 0.2s ease;
    }
    .thp-btn[data-thp-btn="settings"].thp-btn-open svg {
      transform: rotate(45deg);
    }
    /* Quality pill badge matching screenshot: "1080P60 (ИСТОЧНИК)" */
    .thp-quality-pill {
      height: 24px;
      padding: 0 8px;
      border: none;
      border-radius: 4px;
      background: rgba(239, 239, 241, 0.9);
      color: #0e0e10;
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.2px;
      text-transform: uppercase;
      cursor: pointer;
      transition: background 0.12s ease;
      white-space: nowrap;
    }
    .thp-quality-pill:hover {
      background: #fff;
    }
    .thp-quality-pill.thp-btn-open {
      background: #bf94ff;
      color: #0e0e10;
    }
    /* Clip pill button matching screenshot: "[icon] Клип" */
    .thp-clip-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 26px;
      padding: 0 9px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 999px;
      background: rgba(31, 31, 35, 0.82);
      color: #efeff1;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      transition: background 0.12s ease;
      white-space: nowrap;
    }
    .thp-clip-pill:hover {
      background: rgba(54, 54, 62, 0.94);
    }
    .thp-clip-pill:disabled {
      opacity: 0.55;
      cursor: wait;
    }
    .thp-vol-wrap {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .thp-vol-slider {
      width: 68px;
      height: 4px;
      accent-color: #a970ff;
      cursor: pointer;
    }
    .thp-gain-wrap {
      display: none;
      align-items: center;
      gap: 4px;
      padding: 0 6px;
      height: 24px;
      border-radius: 999px;
      background: rgba(0, 230, 138, 0.12);
      border: 1px solid rgba(0, 230, 138, 0.35);
      font-size: 10.5px;
      font-weight: 700;
      color: #00e68a;
      font-variant-numeric: tabular-nums;
    }
    .thp-gain-wrap.visible {
      display: inline-flex;
    }
    .thp-gain-slider {
      width: 52px;
      height: 4px;
      accent-color: #00e68a;
      cursor: pointer;
    }
    .thp-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 24px;
      padding: 0 8px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(24, 24, 27, 0.72);
      color: #dedee3;
      font-size: 11px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    .thp-pill:hover {
      background: rgba(38, 38, 44, 0.94);
      border-color: rgba(145, 70, 255, 0.7);
    }
    .thp-pill-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #00e68a;
    }
    .thp-pill-dot.warn {
      background: #f5a623;
    }
    .thp-pill-dot.bad {
      background: #eb0400;
    }
    .thp-popover {
      position: absolute;
      bottom: 66px;
      right: 12px;
      z-index: 60;
      pointer-events: auto;
      width: 282px;
      padding: 12px;
      border-radius: 8px;
      background: rgba(24, 24, 27, 0.96);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.65);
      font-size: 12px;
      color: #efeff1;
      display: none;
    }
    .thp-popover.left-anchored {
      right: auto;
      left: 12px;
    }
    .thp-popover.open {
      display: block;
    }
    .thp-popover-title {
      font-weight: 700;
      font-size: 12.5px;
      margin-bottom: 8px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      color: #fff;
    }
    .thp-stat-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px 10px;
      margin-bottom: 10px;
      font-variant-numeric: tabular-nums;
    }
    .thp-stat-item {
      display: flex;
      flex-direction: column;
      background: rgba(255, 255, 255, 0.05);
      border-radius: 5px;
      padding: 5px 7px;
    }
    .thp-stat-label {
      font-size: 10px;
      color: #adadb8;
      text-transform: uppercase;
      letter-spacing: 0.3px;
    }
    .thp-stat-val {
      font-size: 13px;
      font-weight: 700;
      color: #efeff1;
      margin-top: 1px;
    }
    .thp-slider-row {
      margin-top: 6px;
      padding-top: 6px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
    }
    .thp-slider-row:first-of-type {
      border-top: none;
      padding-top: 2px;
    }
    .thp-slider-head {
      display: flex;
      justify-content: space-between;
      font-size: 11.5px;
      margin-bottom: 3px;
      font-variant-numeric: tabular-nums;
    }
    .thp-range {
      width: 100%;
      accent-color: #9146ff;
      cursor: pointer;
    }
    .thp-comp-actions {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px solid rgba(255, 255, 255, 0.1);
    }
    .thp-mini-btn {
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: rgba(255, 255, 255, 0.08);
      color: #efeff1;
      border-radius: 4px;
      padding: 4px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .thp-mini-btn:hover {
      background: rgba(255, 255, 255, 0.18);
    }
    .thp-mini-btn.primary {
      border-color: rgba(0, 230, 138, 0.55);
      background: rgba(0, 230, 138, 0.18);
      color: #00e68a;
    }
    .thp-mini-btn.danger {
      border-color: rgba(235, 4, 0, 0.55);
      background: rgba(235, 4, 0, 0.16);
      color: #ff8a88;
    }
    .thp-menu {
      position: absolute;
      bottom: 66px;
      right: 170px;
      z-index: 60;
      pointer-events: auto;
      min-width: 174px;
      padding: 6px;
      border-radius: 6px;
      background: rgba(24, 24, 27, 0.96);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6);
      display: none;
    }
    .thp-menu.open {
      display: block;
    }
    .thp-menu-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      padding: 6px 8px;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: #efeff1;
      font-size: 12px;
      text-align: left;
      cursor: pointer;
    }
    .thp-menu-item:hover {
      background: rgba(255, 255, 255, 0.12);
    }
    .thp-menu-item.active {
      color: #bf94ff;
      font-weight: 700;
    }
    .thp-toast {
      position: absolute;
      top: 14px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 55;
      padding: 6px 12px;
      border-radius: 6px;
      background: rgba(24, 24, 27, 0.88);
      border: 1px solid rgba(145, 70, 255, 0.6);
      color: #fff;
      font-size: 12px;
      font-weight: 600;
      pointer-events: none;
      opacity: 0;
      transition: opacity 0.2s ease;
    }
    .thp-toast.visible {
      opacity: 1;
    }
    .thp-reenable-pill {
      position: absolute;
      top: 12px;
      right: 12px;
      z-index: 30;
      padding: 5px 10px;
      border-radius: 999px;
      border: 1px solid rgba(145, 70, 255, 0.65);
      background: rgba(24, 24, 27, 0.85);
      color: #d7b8ff;
      font-family: Inter, "Helvetica Neue", Arial, sans-serif;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      opacity: 0.25;
      transition: opacity 0.15s ease, background 0.15s ease;
    }
    .thp-reenable-pill:hover {
      opacity: 1;
      background: rgba(145, 70, 255, 0.9);
      color: #fff;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

export class PlayerUi {
  private readonly actions: PlayerUiActions;
  private container: HTMLElement | null = null;
  private root: HTMLDivElement | null = null;
  private video: HTMLVideoElement | null = null;
  private reenableBtn: HTMLButtonElement | null = null;
  private settingsSnapshot: ExtensionSettings | null = null;

  // Timeline / DVR elements
  private timelineSection: HTMLDivElement | null = null;
  private timeDisplayEl: HTMLSpanElement | null = null;
  private liveBadgeBtn: HTMLButtonElement | null = null;
  private liveBadgeText: HTMLSpanElement | null = null;
  private seekbarWrap: HTMLDivElement | null = null;
  private seekbarFill: HTMLDivElement | null = null;
  private seekbarThumb: HTMLDivElement | null = null;
  private dvrAvailable = false;
  private dvrDurationSec = 0;
  private isDraggingSeek = false;

  // Bottom bar elements
  private playBtn: HTMLButtonElement | null = null;
  private muteBtn: HTMLButtonElement | null = null;
  private volSlider: HTMLInputElement | null = null;
  private compBtn: HTMLButtonElement | null = null;
  private gainWrap: HTMLDivElement | null = null;
  private gainSliderBar: HTMLInputElement | null = null;
  private gainBarText: HTMLSpanElement | null = null;
  private pillBtn: HTMLButtonElement | null = null;
  private pillDot: HTMLSpanElement | null = null;
  private pillText: HTMLSpanElement | null = null;
  private qualityBtn: HTMLButtonElement | null = null;
  private clipBtn: HTMLButtonElement | null = null;
  private gearBtn: HTMLButtonElement | null = null;
  private pipBtn: HTMLButtonElement | null = null;
  private theaterBtn: HTMLButtonElement | null = null;
  private freezeCanvas: HTMLCanvasElement | null = null;
  private unmuteBannerBtn: HTMLButtonElement | null = null;
  private spinner: HTMLDivElement | null = null;
  private toast: HTMLDivElement | null = null;

  // Popovers & Menus
  private statsPopover: HTMLDivElement | null = null;
  private compPopover: HTMLDivElement | null = null;
  private qualityMenu: HTMLDivElement | null = null;
  private latencyRange: HTMLInputElement | null = null;
  private latencyValueEl: HTMLSpanElement | null = null;
  private statEls: Record<string, HTMLElement> = {};
  private compInputs: Record<string, HTMLInputElement> = {};
  private compLabels: Record<string, HTMLElement> = {};
  private compReductionEl: HTMLElement | null = null;
  private compTogglePopoverBtn: HTMLButtonElement | null = null;

  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private resetClickTimer: ReturnType<typeof setTimeout> | null = null;
  private lastQualitiesKey = "";
  private activeQualityIndex = -1;
  private suppressNextClickToggle = false;
  private keydownHandler: ((e: KeyboardEvent) => void) | null = null;
  private outsidePointerHandler: ((e: PointerEvent) => void) | null = null;
  private fsHandler: (() => void) | null = null;
  private containerActivityHandler: (() => void) | null = null;
  private containerLeaveHandler: (() => void) | null = null;

  constructor(actions: PlayerUiActions) {
    this.actions = actions;
  }

  public mount(
    container: HTMLElement,
    settings: ExtensionSettings,
    _channel: string | null = null
  ): HTMLVideoElement {
    this.unmount();
    ensureUiStyles();

    this.container = container;
    this.settingsSnapshot = settings;
    this.dvrAvailable = false;
    this.dvrDurationSec = 0;
    this.isDraggingSeek = false;

    const computedPos = window.getComputedStyle(container).position;
    if (computedPos === "static") {
      container.style.position = "relative";
    }

    const root = document.createElement("div");
    root.className = "thp-root";
    root.setAttribute(OUR_ROOT_ATTR, "true");

    // Light-DOM <video> (mandatory for twitch-anti-spoiler-extension discovery!)
    const video = document.createElement("video");
    video.className = "thp-video";
    video.setAttribute(OUR_VIDEO_ATTR, "true");
    video.playsInline = true;
    video.autoplay = true;
    video.controls = false;
    video.volume = settings.volume;
    video.muted = settings.muted;

    const freezeCanvas = document.createElement("canvas");
    freezeCanvas.className = "thp-freeze-frame";

    const unmuteBannerBtn = document.createElement("button");
    unmuteBannerBtn.type = "button";
    unmuteBannerBtn.className = "thp-unmute-banner";
    unmuteBannerBtn.setAttribute("data-thp-btn", "unmute-banner");
    unmuteBannerBtn.innerHTML = `${SVG_VOL_MUTE}<span>Включить звук</span>`;
    unmuteBannerBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.actions.onUserInteraction();
      const targetVol =
        this.settingsSnapshot && this.settingsSnapshot.volume > 0
          ? this.settingsSnapshot.volume
          : 1;
      this.actions.onVolumeChange(targetVol, false);
    });

    const clickLayer = document.createElement("div");
    clickLayer.className = "thp-click-layer";
    clickLayer.addEventListener("click", () => {
      this.actions.onUserInteraction();
      if (this.suppressNextClickToggle) {
        this.suppressNextClickToggle = false;
        return;
      }
      this.closePopovers();
      this.actions.onTogglePlayPause();
    });
    clickLayer.addEventListener("dblclick", () => {
      this.actions.onUserInteraction();
      this.actions.onToggleFullscreen();
    });

    // FFZ-style scroll wheel volume control over the video area
    root.addEventListener(
      "wheel",
      (e: WheelEvent) => {
        if (!this.video || !this.settingsSnapshot?.wheelVolumeControl) return;
        if ((e.target as HTMLElement | null)?.closest(".thp-popover, .thp-menu")) {
          return;
        }
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.05 : -0.05;
        const baseVol = this.video.muted ? 0 : this.video.volume;
        const nextVol = Math.round(Math.min(1, Math.max(0, baseVol + delta)) * 100) / 100;
        this.actions.onVolumeChange(nextVol, nextVol === 0);
        this.showToast(`Громкость: ${Math.round(nextVol * 100)}%`);
      },
      { passive: false }
    );

    const spinner = document.createElement("div");
    spinner.className = "thp-spinner visible";

    const toast = document.createElement("div");
    toast.className = "thp-toast";

    const hud = document.createElement("div");
    hud.className = "thp-hud";
    hud.addEventListener("click", (e) => {
      e.stopPropagation();
      this.actions.onUserInteraction();
    });

    // === TOP ROW: Uptime + В ЭФИРЕ + Full-width Purple DVR Seekbar ===
    const timelineSection = document.createElement("div");
    timelineSection.className = "thp-timeline-section";

    const timelineMeta = document.createElement("div");
    timelineMeta.className = "thp-timeline-meta";

    const timeDisplay = document.createElement("span");
    timeDisplay.className = "thp-time-display";
    timeDisplay.textContent = "00:00:00";

    const liveBadgeBtn = document.createElement("button");
    liveBadgeBtn.type = "button";
    liveBadgeBtn.className = "thp-live-badge";
    liveBadgeBtn.setAttribute("data-thp-btn", "live-badge");
    liveBadgeBtn.title = "Перейти к прямому эфиру";
    const liveBadgeDot = document.createElement("span");
    liveBadgeDot.className = "thp-live-badge-dot";
    const liveBadgeText = document.createElement("span");
    liveBadgeText.textContent = "В ЭФИРЕ";
    liveBadgeBtn.append(liveBadgeDot, liveBadgeText);
    liveBadgeBtn.addEventListener("click", () => {
      this.actions.onSnapToLive();
    });

    timelineMeta.append(timeDisplay, liveBadgeBtn);

    const seekbarWrap = document.createElement("div");
    seekbarWrap.className = "thp-seekbar-wrap readonly";
    seekbarWrap.setAttribute("data-thp-seekbar", "true");

    const seekbarTrack = document.createElement("div");
    seekbarTrack.className = "thp-seekbar-track";

    const seekbarFill = document.createElement("div");
    seekbarFill.className = "thp-seekbar-fill";

    const seekbarThumb = document.createElement("div");
    seekbarThumb.className = "thp-seekbar-thumb";

    const seekTooltip = document.createElement("div");
    seekTooltip.className = "thp-seek-tooltip";

    seekbarTrack.append(seekbarFill, seekbarThumb);
    seekbarWrap.append(seekbarTrack, seekTooltip);

    const calcRatioFromClientX = (clientX: number): number => {
      const rect = seekbarTrack.getBoundingClientRect();
      if (rect.width <= 0) return 1;
      return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    };

    const updateHoverPreview = (clientX: number) => {
      if (!this.dvrAvailable || this.dvrDurationSec <= 0) {
        seekTooltip.classList.remove("visible");
        return;
      }
      const ratio = calcRatioFromClientX(clientX);
      const targetSec = Math.floor(ratio * this.dvrDurationSec);
      const offsetSec = Math.max(0, Math.floor(this.dvrDurationSec - targetSec));
      const clampedPct = Math.min(96, Math.max(4, ratio * 100));
      seekTooltip.style.left = `${clampedPct.toFixed(2)}%`;
      seekTooltip.textContent =
        offsetSec <= 12 ? "В ЭФИРЕ" : `-${formatOffsetColon(offsetSec)}`;
      seekTooltip.classList.add("visible");

      if (this.isDraggingSeek) {
        seekbarFill.style.width = `${(ratio * 100).toFixed(2)}%`;
        seekbarThumb.style.left = `${(ratio * 100).toFixed(2)}%`;
      }
    };

    seekbarWrap.addEventListener("pointermove", (e: PointerEvent) => {
      updateHoverPreview(e.clientX);
    });
    seekbarWrap.addEventListener("pointerleave", () => {
      if (!this.isDraggingSeek) {
        seekTooltip.classList.remove("visible");
      }
    });
    seekbarWrap.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0) return;
      if (!this.dvrAvailable || this.dvrDurationSec <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      this.isDraggingSeek = true;
      seekbarWrap.classList.add("dragging");
      try {
        seekbarWrap.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      updateHoverPreview(e.clientX);
    });
    seekbarWrap.addEventListener("pointerup", (e: PointerEvent) => {
      if (!this.isDraggingSeek) return;
      e.stopPropagation();
      this.isDraggingSeek = false;
      seekbarWrap.classList.remove("dragging");
      seekTooltip.classList.remove("visible");
      try {
        seekbarWrap.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (this.dvrAvailable && this.dvrDurationSec > 0) {
        const ratio = calcRatioFromClientX(e.clientX);
        const targetSec = Math.floor(ratio * this.dvrDurationSec);
        this.actions.onSeekDvr(targetSec);
      }
    });
    seekbarWrap.addEventListener("pointercancel", () => {
      if (!this.isDraggingSeek) return;
      this.isDraggingSeek = false;
      seekbarWrap.classList.remove("dragging");
      seekTooltip.classList.remove("visible");
    });

    timelineSection.append(timelineMeta, seekbarWrap);

    // === BOTTOM ROW: Controls matching user's exact screenshot ===
    const controls = document.createElement("div");
    controls.className = "thp-controls";

    // --- LEFT GROUP: Pause | Volume + Slider | FFZ Compressor (+Gain) | Status Pill ---
    const left = document.createElement("div");
    left.className = "thp-group";

    const playBtn = this.makeBtn("Пауза / Плей (Space)", SVG_PAUSE, () => {
      this.actions.onTogglePlayPause();
    });
    playBtn.setAttribute("data-thp-btn", "play");

    const volWrap = document.createElement("div");
    volWrap.className = "thp-vol-wrap";

    const muteBtn = this.makeBtn(
      "Звук (M)",
      settings.muted || settings.volume === 0 ? SVG_VOL_MUTE : SVG_VOL_ON,
      () => {
        if (!this.video) return;
        const nextMuted = !this.video.muted;
        const nextVol = !nextMuted && this.video.volume === 0 ? 0.5 : this.video.volume;
        this.actions.onVolumeChange(nextVol, nextMuted);
      }
    );
    muteBtn.setAttribute("data-thp-btn", "mute");

    const volSlider = document.createElement("input");
    volSlider.type = "range";
    volSlider.className = "thp-vol-slider";
    volSlider.min = "0";
    volSlider.max = "1";
    volSlider.step = "0.02";
    volSlider.value = String(settings.muted ? 0 : settings.volume);
    volSlider.title = "Громкость (также колесо мыши)";
    volSlider.addEventListener("input", () => {
      const val = Number.parseFloat(volSlider.value);
      this.actions.onVolumeChange(val, val === 0);
    });
    volWrap.append(muteBtn, volSlider);

    // FFZ Audio Compressor right next to volume (exact position from screenshot!)
    const compBtn = this.makeBtn(
      "FFZ Компрессор звука (ЛКМ — вкл/выкл, ПКМ — настройки, клавиша C)",
      SVG_COMPRESSOR,
      () => {
        const nextEnabled = !(this.settingsSnapshot?.compressor.enabled ?? false);
        this.actions.onCompressorChange({ enabled: nextEnabled });
        this.showToast(
          nextEnabled ? "Компрессор звука: ВКЛ (FFZ)" : "Компрессор звука: ВЫКЛ"
        );
      }
    );
    compBtn.setAttribute("data-thp-btn", "compressor");
    compBtn.classList.toggle("thp-btn-active", settings.compressor.enabled);
    compBtn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.statsPopover?.classList.remove("open");
      this.qualityMenu?.classList.remove("open");
      this.compPopover?.classList.toggle("open");
      this.syncPopoverStates();
    });

    // FFZ Gain slider pill (appears right next to Compressor when ON)
    const gainWrap = document.createElement("div");
    gainWrap.className = `thp-gain-wrap${settings.compressor.enabled ? " visible" : ""}`;
    gainWrap.title = "FFZ Gain Control (усиление после компрессора, до 200%)";
    const gainBarText = document.createElement("span");
    gainBarText.textContent = `${Math.round(settings.compressor.gain * 100)}%`;
    const gainSliderBar = document.createElement("input");
    gainSliderBar.type = "range";
    gainSliderBar.className = "thp-gain-slider";
    gainSliderBar.min = "0";
    gainSliderBar.max = "2";
    gainSliderBar.step = "0.05";
    gainSliderBar.value = String(Math.min(2, settings.compressor.gain));
    gainSliderBar.addEventListener("input", () => {
      const g = Number.parseFloat(gainSliderBar.value);
      this.actions.onCompressorChange({ gain: g });
    });
    gainWrap.append(gainSliderBar, gainBarText);

    // Compact HLS status pill (node + latency + catch-up rate; click snaps to live)
    const pillBtn = document.createElement("button");
    pillBtn.type = "button";
    pillBtn.className = "thp-pill";
    pillBtn.title = "Нажмите для синхронизации с прямым эфиром";
    const pillDot = document.createElement("span");
    pillDot.className = "thp-pill-dot";
    const pillText = document.createElement("span");
    pillText.textContent = "HLS · ...";
    pillBtn.append(pillDot, pillText);
    pillBtn.style.display = settings.showHudPill ? "inline-flex" : "none";
    pillBtn.addEventListener("click", () => {
      this.closePopovers();
      this.actions.onSnapToLive();
      this.showToast("Синхронизация с эфиром");
    });

    left.append(playBtn, volWrap, compBtn, gainWrap, pillBtn);

    // --- RIGHT GROUP (EXACT order from screenshot!):
    // 1. Quality pill ("1080P60 (ИСТОЧНИК)")
    // 2. Clip pill ("Клип")
    // 3. Settings Gear (⚙)
    // 4. Theater Mode (Alt+T)
    // 5. FFZ Reset Player / Switch Node (↻)
    // 6. Picture-in-Picture (PiP)
    // 7. Fullscreen (F)
    const right = document.createElement("div");
    right.className = "thp-group";

    // 1. Quality pill
    const qualityBtn = document.createElement("button");
    qualityBtn.type = "button";
    qualityBtn.className = "thp-quality-pill";
    qualityBtn.title = "Качество видео";
    qualityBtn.textContent = "SOURCE";
    qualityBtn.setAttribute("data-thp-btn", "quality");
    qualityBtn.setAttribute("aria-expanded", "false");
    qualityBtn.addEventListener("click", () => {
      this.statsPopover?.classList.remove("open");
      this.compPopover?.classList.remove("open");
      this.qualityMenu?.classList.toggle("open");
      this.syncPopoverStates();
    });

    // 2. Clip pill
    const clipBtn = document.createElement("button");
    clipBtn.type = "button";
    clipBtn.className = "thp-clip-pill";
    clipBtn.title = "Создать клип (Alt+X)";
    clipBtn.setAttribute("data-thp-btn", "clip");
    clipBtn.innerHTML = `${SVG_CLIP}<span>Клип</span>`;
    clipBtn.addEventListener("click", () => {
      this.actions.onClip();
    });

    // 3. Settings Gear (opens HLS Settings, Latency 2-5s, Stats & Native fallback toggle)
    const gearBtn = this.makeBtn("Настройки плеера (HLS, задержка 2–5с, откат на родной)", SVG_GEAR, () => {
      this.qualityMenu?.classList.remove("open");
      this.compPopover?.classList.remove("open");
      this.statsPopover?.classList.toggle("open");
      this.syncPopoverStates();
    });
    gearBtn.setAttribute("data-thp-btn", "settings");
    gearBtn.setAttribute("aria-expanded", "false");

    // 4. Theater Mode
    const theaterBtn = this.makeBtn("Театральный режим (Alt+T)", SVG_THEATER, () => {
      this.actions.onToggleTheater();
      setTimeout(() => this.syncTheaterUi(), 120);
    });
    theaterBtn.setAttribute("data-thp-btn", "theater");

    // 5. FFZ Reset Player / Edge Node Switch
    const resetBtn = this.makeBtn(
      "Клик — сменить edge-ноду; Двойной клик — полный сброс плеера (FFZ Reset)",
      SVG_RESET,
      () => {
        resetBtn.classList.remove("thp-spinning");
        void resetBtn.offsetWidth;
        resetBtn.classList.add("thp-spinning");
        if (this.resetClickTimer !== null) {
          clearTimeout(this.resetClickTimer);
          this.resetClickTimer = null;
          this.showToast("Полный сброс плеера...");
          this.actions.onResetPlayer();
          return;
        }
        this.resetClickTimer = setTimeout(() => {
          this.resetClickTimer = null;
          this.showToast("Переключение ноды...");
          this.actions.onSwitchNode();
        }, 260);
      }
    );
    resetBtn.setAttribute("data-thp-btn", "reset");

    // 6. Picture-in-Picture (PiP)
    const pipBtn = this.makeBtn("Картинка в картинке (PiP)", SVG_PIP, () => {
      void this.togglePictureInPicture();
    });
    pipBtn.setAttribute("data-thp-btn", "pip");
    if (!document.pictureInPictureEnabled) {
      pipBtn.style.display = "none";
    }

    // 7. Fullscreen
    const fsBtn = this.makeBtn("Полный экран (F)", SVG_FULLSCREEN, () => {
      this.actions.onToggleFullscreen();
    });
    fsBtn.setAttribute("data-thp-btn", "fullscreen");

    right.append(qualityBtn, clipBtn, gearBtn, theaterBtn, resetBtn, pipBtn, fsBtn);
    controls.append(left, right);
    hud.append(timelineSection, controls);

    // Popovers
    const statsPopover = this.buildStatsPopover(settings);
    statsPopover.addEventListener("click", (e) => e.stopPropagation());

    const compPopover = this.buildCompressorPopover(settings.compressor);
    compPopover.classList.add("left-anchored");
    compPopover.addEventListener("click", (e) => e.stopPropagation());

    const qualityMenu = document.createElement("div");
    qualityMenu.className = "thp-menu";
    qualityMenu.addEventListener("click", (e) => e.stopPropagation());

    root.append(
      video,
      freezeCanvas,
      clickLayer,
      spinner,
      unmuteBannerBtn,
      toast,
      hud,
      statsPopover,
      compPopover,
      qualityMenu
    );
    container.appendChild(root);

    // Auto-hide controls on mouse idle
    const hasOpenPopover = () =>
      statsPopover.classList.contains("open") ||
      compPopover.classList.contains("open") ||
      qualityMenu.classList.contains("open");

    const bumpActivity = () => {
      root.classList.remove("thp-idle");
      if (this.idleTimer !== null) clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        if (!hasOpenPopover() && !this.isDraggingSeek && this.video && !this.video.paused) {
          root.classList.add("thp-idle");
        }
      }, 2600);
    };
    const onLeave = () => {
      if (!hasOpenPopover() && !this.isDraggingSeek && this.video && !this.video.paused) {
        root.classList.add("thp-idle");
      }
    };
    this.containerActivityHandler = bumpActivity;
    this.containerLeaveHandler = onLeave;
    container.addEventListener("mousemove", bumpActivity);
    container.addEventListener("mouseenter", bumpActivity);
    container.addEventListener("mouseleave", onLeave);

    // Video & PiP state sync
    video.addEventListener("play", () => {
      if (this.playBtn) this.playBtn.innerHTML = SVG_PAUSE;
      bumpActivity();
    });
    video.addEventListener("pause", () => {
      if (this.playBtn) this.playBtn.innerHTML = SVG_PLAY;
      root.classList.remove("thp-idle");
    });
    video.addEventListener("volumechange", () => this.syncVolumeUi());
    video.addEventListener("enterpictureinpicture", () => this.syncPipUi());
    video.addEventListener("leavepictureinpicture", () => this.syncPipUi());

    this.fsHandler = () => {
      this.syncPipUi();
      this.syncTheaterUi();
    };
    document.addEventListener("fullscreenchange", this.fsHandler);

    // Keyboard shortcuts (never steal typing from chat or inputs!)
    this.keydownHandler = (e: KeyboardEvent) => {
      if (!this.root || !this.video) return;
      if (e.ctrlKey || e.metaKey) return;

      const key = e.key.toLowerCase();
      if (
        key === "escape" &&
        hasOpenPopover() &&
        (!isEditableTarget(e.target) ||
          (e.target instanceof Node && this.root.contains(e.target)))
      ) {
        e.preventDefault();
        e.stopPropagation();
        this.closePopovers();
        return;
      }

      if (isEditableTarget(e.target)) return;
      if (e.altKey && key === "t") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.actions.onToggleTheater();
        setTimeout(() => this.syncTheaterUi(), 120);
        return;
      }
      if (e.altKey && key === "x") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.actions.onClip();
        return;
      }
      if (e.altKey) return;

      if (key === " " || key === "k") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.actions.onUserInteraction();
        this.actions.onTogglePlayPause();
      } else if (key === "m") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        const nextMuted = !this.video.muted;
        const nextVol = !nextMuted && this.video.volume === 0 ? 0.5 : this.video.volume;
        this.actions.onVolumeChange(nextVol, nextMuted);
      } else if (key === "f") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.actions.onToggleFullscreen();
      } else if (key === "c") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.actions.onUserInteraction();
        const nextEnabled = !(this.settingsSnapshot?.compressor.enabled ?? false);
        this.actions.onCompressorChange({ enabled: nextEnabled });
        this.showToast(
          nextEnabled ? "Компрессор звука: ВКЛ (FFZ)" : "Компрессор звука: ВЫКЛ"
        );
      } else if ((key === "arrowleft" || key === "j") && this.dvrAvailable) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.actions.onSeekRelativeDvr(-10);
        this.showToast("⏪ -10с");
      } else if ((key === "arrowright" || key === "l") && this.dvrAvailable) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.actions.onSeekRelativeDvr(10);
        this.showToast("⏩ +10с");
      }
    };
    window.addEventListener("keydown", this.keydownHandler, true);

    this.outsidePointerHandler = (e: PointerEvent) => {
      if (!hasOpenPopover()) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          '.thp-popover, .thp-menu, [data-thp-btn="settings"], [data-thp-btn="quality"], [data-thp-btn="compressor"]'
        )
      ) {
        return;
      }
      if (target?.closest(".thp-click-layer")) {
        this.suppressNextClickToggle = true;
      }
      this.closePopovers();
    };
    document.addEventListener("pointerdown", this.outsidePointerHandler, true);

    this.root = root;
    this.video = video;
    this.timelineSection = timelineSection;
    this.timeDisplayEl = timeDisplay;
    this.liveBadgeBtn = liveBadgeBtn;
    this.liveBadgeText = liveBadgeText;
    this.seekbarWrap = seekbarWrap;
    this.seekbarFill = seekbarFill;
    this.seekbarThumb = seekbarThumb;
    this.playBtn = playBtn;
    this.muteBtn = muteBtn;
    this.volSlider = volSlider;
    this.compBtn = compBtn;
    this.gainWrap = gainWrap;
    this.gainSliderBar = gainSliderBar;
    this.gainBarText = gainBarText;
    this.pillBtn = pillBtn;
    this.pillDot = pillDot;
    this.pillText = pillText;
    this.qualityBtn = qualityBtn;
    this.clipBtn = clipBtn;
    this.gearBtn = gearBtn;
    this.pipBtn = pipBtn;
    this.theaterBtn = theaterBtn;
    this.freezeCanvas = freezeCanvas;
    this.unmuteBannerBtn = unmuteBannerBtn;
    this.spinner = spinner;
    this.toast = toast;
    this.statsPopover = statsPopover;
    this.compPopover = compPopover;
    this.qualityMenu = qualityMenu;

    this.syncTheaterUi();
    this.syncPipUi();

    return video;
  }

  public showDisabledPill(container: HTMLElement): void {
    this.unmount();
    ensureUiStyles();
    this.container = container;

    const computedPos = window.getComputedStyle(container).position;
    if (computedPos === "static") {
      container.style.position = "relative";
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "thp-reenable-pill";
    btn.setAttribute(OUR_ROOT_ATTR, "true");
    btn.textContent = "Включить HLS";
    btn.title = "Переключиться обратно на Resilient HLS Player";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.actions.onToggleEngine(true);
    });
    container.appendChild(btn);
    this.reenableBtn = btn;
  }

  public unmount(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.resetClickTimer !== null) {
      clearTimeout(this.resetClickTimer);
      this.resetClickTimer = null;
    }
    if (this.keydownHandler) {
      window.removeEventListener("keydown", this.keydownHandler, true);
      this.keydownHandler = null;
    }
    if (this.outsidePointerHandler) {
      document.removeEventListener("pointerdown", this.outsidePointerHandler, true);
      this.outsidePointerHandler = null;
    }
    if (this.fsHandler) {
      document.removeEventListener("fullscreenchange", this.fsHandler);
      this.fsHandler = null;
    }
    if (this.container) {
      if (this.containerActivityHandler) {
        this.container.removeEventListener("mousemove", this.containerActivityHandler);
        this.container.removeEventListener("mouseenter", this.containerActivityHandler);
      }
      if (this.containerLeaveHandler) {
        this.container.removeEventListener("mouseleave", this.containerLeaveHandler);
      }
    }
    this.containerActivityHandler = null;
    this.containerLeaveHandler = null;
    if (this.root) {
      this.root.remove();
      this.root = null;
    }
    if (this.reenableBtn) {
      this.reenableBtn.remove();
      this.reenableBtn = null;
    }
    this.video = null;
    this.container = null;
    this.timelineSection = null;
    this.timeDisplayEl = null;
    this.liveBadgeBtn = null;
    this.liveBadgeText = null;
    this.seekbarWrap = null;
    this.seekbarFill = null;
    this.seekbarThumb = null;
    this.playBtn = null;
    this.muteBtn = null;
    this.volSlider = null;
    this.compBtn = null;
    this.gainWrap = null;
    this.gainSliderBar = null;
    this.gainBarText = null;
    this.pillBtn = null;
    this.pillDot = null;
    this.pillText = null;
    this.qualityBtn = null;
    this.clipBtn = null;
    this.gearBtn = null;
    this.pipBtn = null;
    this.theaterBtn = null;
    this.freezeCanvas = null;
    this.unmuteBannerBtn = null;
    this.spinner = null;
    this.toast = null;
    this.statsPopover = null;
    this.compPopover = null;
    this.qualityMenu = null;
    this.latencyRange = null;
    this.latencyValueEl = null;
    this.statEls = {};
    this.compInputs = {};
    this.compLabels = {};
    this.compReductionEl = null;
    this.compTogglePopoverBtn = null;
    this.lastQualitiesKey = "";
    this.isDraggingSeek = false;
    this.suppressNextClickToggle = false;
  }

  public captureFreezeFrame(): void {
    const video = this.video;
    const canvas = this.freezeCanvas;
    if (!video || !canvas || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    try {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.classList.add("visible");
    } catch {
      // ignore cross-origin or decode errors
    }
  }

  public clearFreezeFrame(): void {
    if (!this.freezeCanvas) return;
    this.freezeCanvas.classList.remove("visible");
  }

  public setClipBusy(busy: boolean): void {
    if (!this.clipBtn) return;
    this.clipBtn.disabled = busy;
  }

  public updateSettings(settings: ExtensionSettings): void {
    this.settingsSnapshot = settings;
    if (this.pillBtn) {
      this.pillBtn.style.display = settings.showHudPill ? "inline-flex" : "none";
    }
    if (this.latencyRange) {
      this.latencyRange.value = String(settings.targetLatencySec);
    }
    if (this.latencyValueEl) {
      this.latencyValueEl.textContent = `${settings.targetLatencySec.toFixed(1)}с`;
    }
    this.syncCompressorUi(settings.compressor);
    this.syncVolumeUi();
  }

  public updateTelemetry(t: PlayerTelemetry): void {
    if (!this.root) return;

    if (this.spinner) {
      const showSpinner = t.status === "loading" || t.status === "switching-node";
      this.spinner.classList.toggle("visible", showSpinner);
    }

    if (this.unmuteBannerBtn) {
      const showUnmute = Boolean(t.autoplayMuted && this.video?.muted && t.active);
      this.unmuteBannerBtn.classList.toggle("visible", showUnmute);
    }

    // Update DVR timeline bar & timestamp (ONLY visible when stream has an active VOD recording!)
    const showDvrTimeline = Boolean(t.dvrAvailable && (t.dvrDurationSec ?? 0) > 0);
    this.dvrAvailable = showDvrTimeline;
    this.dvrDurationSec = t.dvrDurationSec ?? 0;

    if (this.timelineSection) {
      this.timelineSection.classList.toggle("available", showDvrTimeline);
    }

    if (this.seekbarWrap) {
      this.seekbarWrap.classList.toggle("readonly", !showDvrTimeline);
      this.seekbarWrap.title = showDvrTimeline
        ? "Перемотка назад по записи стрима (DVR) · Стрелки ← / → (±10с)"
        : "";
    }

    const posSec = t.dvrPositionSec ?? t.dvrDurationSec ?? 0;
    if (this.timeDisplayEl) {
      this.timeDisplayEl.textContent =
        t.dvrDurationSec !== null ? formatHms(posSec) : "LIVE";
    }

    if (this.liveBadgeBtn && this.liveBadgeText) {
      if (t.dvrActive && t.dvrDurationSec !== null && t.dvrPositionSec !== null) {
        const behind = Math.max(0, Math.floor(t.dvrDurationSec - t.dvrPositionSec));
        this.liveBadgeBtn.classList.add("dvr-behind");
        this.liveBadgeText.textContent = `В ЭФИР · -${formatShortOffset(behind)}`;
      } else {
        this.liveBadgeBtn.classList.remove("dvr-behind");
        this.liveBadgeText.textContent = "В ЭФИРЕ";
      }
    }

    if (!this.isDraggingSeek && this.seekbarFill && this.seekbarThumb) {
      const pct =
        t.dvrActive && t.dvrDurationSec && t.dvrDurationSec > 0 && t.dvrPositionSec !== null
          ? Math.min(100, Math.max(0, (t.dvrPositionSec / t.dvrDurationSec) * 100))
          : 100;
      this.seekbarFill.style.width = `${pct.toFixed(2)}%`;
      this.seekbarThumb.style.left = `${pct.toFixed(2)}%`;
    }

    // Status pill
    const lat = resolveControllableLatencySec(
      t.broadcasterLatencySec,
      t.liveEdgeLatencySec
    );
    const latText = t.dvrActive
      ? "DVR"
      : lat !== null
        ? `${lat.toFixed(1)}с`
        : "...";
    const nodeText = t.node ?? "edge";

    if (this.pillText) {
      const rateSuffix =
        !t.dvrActive && t.playbackRate > 1.01
          ? ` · ${t.playbackRate.toFixed(2)}x`
          : "";
      this.pillText.textContent = `${nodeText} · ${latText}${rateSuffix}`;
    }
    if (this.pillDot) {
      this.pillDot.classList.remove("warn", "bad");
      if (t.status === "error" || (!t.dvrActive && lat !== null && lat > 6.5)) {
        this.pillDot.classList.add("bad");
      } else if (
        t.status === "switching-node" ||
        t.dvrActive ||
        (lat !== null && lat > 5.0)
      ) {
        this.pillDot.classList.add("warn");
      }
    }

    // Quality pill formatting matching screenshot: "1080P60 (ИСТОЧНИК)"
    if (this.qualityBtn) {
      this.qualityBtn.textContent = formatQualityPillLabel(t.qualityLabel);
    }

    if (this.compReductionEl) {
      this.compReductionEl.textContent = t.compressorActive
        ? `${t.compressorReductionDb.toFixed(1)} dB`
        : "Выкл";
    }

    if (this.statEls.node) this.statEls.node.textContent = nodeText;
    if (this.statEls.latency) this.statEls.latency.textContent = latText;
    if (this.statEls.buffer) this.statEls.buffer.textContent = `${t.bufferSec.toFixed(1)}с`;
    if (this.statEls.quality) this.statEls.quality.textContent = t.qualityLabel;
    if (this.statEls.hedged) this.statEls.hedged.textContent = String(t.hedgedWins);
    if (this.statEls.switches) this.statEls.switches.textContent = String(t.nodeSwitches);
    if (this.statEls.stalls) this.statEls.stalls.textContent = String(t.realStalls);
    if (this.statEls.rtt) {
      this.statEls.rtt.textContent =
        t.playlistRttMs !== null ? `${t.playlistRttMs}мс` : "—";
    }

    this.syncTheaterUi();
    this.renderQualityMenu(t.qualities, t.qualityIndex);
  }

  public showToast(message: string): void {
    if (!this.toast) return;
    this.toast.textContent = message;
    this.toast.classList.add("visible");
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast?.classList.remove("visible");
    }, 2000);
  }

  public getContainer(): HTMLElement | null {
    return this.container;
  }

  private async togglePictureInPicture(): Promise<void> {
    if (!this.video || !document.pictureInPictureEnabled) return;
    if (document.fullscreenElement && document.fullscreenElement.contains(this.video)) {
      this.showToast("PiP недоступен в полноэкранном режиме");
      return;
    }
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await this.video.requestPictureInPicture();
      }
    } catch {
      this.showToast("Не удалось включить PiP");
    }
    this.syncPipUi();
  }

  private buildStatsPopover(settings: ExtensionSettings): HTMLDivElement {
    const pop = document.createElement("div");
    pop.className = "thp-popover";

    const title = document.createElement("div");
    title.className = "thp-popover-title";
    title.innerHTML = `<span>Resilient HLS Engine</span><span style="color:#00e68a;font-size:11px;">LIVE</span>`;

    const grid = document.createElement("div");
    grid.className = "thp-stat-grid";

    const stats: Array<[string, string]> = [
      ["node", "Edge Нода"],
      ["latency", "Задержка"],
      ["buffer", "Буфер"],
      ["rtt", "Playlist RTT"],
      ["hedged", "Hedged Wins"],
      ["switches", "Смен ноды"],
      ["stalls", "Сталлы"],
      ["quality", "Качество"],
    ];

    this.statEls = {};
    for (const [key, label] of stats) {
      const cell = document.createElement("div");
      cell.className = "thp-stat-item";
      const lbl = document.createElement("span");
      lbl.className = "thp-stat-label";
      lbl.textContent = label;
      const val = document.createElement("span");
      val.className = "thp-stat-val";
      val.textContent = "—";
      cell.append(lbl, val);
      grid.appendChild(cell);
      this.statEls[key] = val;
    }

    const sliderRow = document.createElement("div");
    sliderRow.className = "thp-slider-row";

    const sliderHead = document.createElement("div");
    sliderHead.className = "thp-slider-head";
    const sLabel = document.createElement("span");
    sLabel.textContent = "Окно задержки (2–5с)";
    const sVal = document.createElement("span");
    sVal.style.fontWeight = "700";
    sVal.style.color = "#bf94ff";
    sVal.textContent = `${settings.targetLatencySec.toFixed(1)}с`;
    sliderHead.append(sLabel, sVal);

    const range = document.createElement("input");
    range.type = "range";
    range.className = "thp-range";
    range.min = "2.0";
    range.max = "5.0";
    range.step = "0.5";
    range.value = String(settings.targetLatencySec);
    range.addEventListener("input", () => {
      const val = Number.parseFloat(range.value);
      sVal.textContent = `${val.toFixed(1)}с`;
      this.actions.onLatencyChange(val);
    });

    sliderRow.append(sliderHead, range);

    const footer = document.createElement("div");
    footer.className = "thp-comp-actions";

    const openCompBtn = document.createElement("button");
    openCompBtn.type = "button";
    openCompBtn.className = "thp-mini-btn";
    openCompBtn.textContent = "Компрессор FFZ";
    openCompBtn.addEventListener("click", () => {
      this.statsPopover?.classList.remove("open");
      this.compPopover?.classList.toggle("open");
      this.syncPopoverStates();
    });

    const disableBtn = document.createElement("button");
    disableBtn.type = "button";
    disableBtn.className = "thp-mini-btn danger";
    disableBtn.setAttribute("data-thp-btn", "engine-toggle");
    disableBtn.textContent = "Родной плеер";
    disableBtn.title = "Выключить HLS-движок и вернуться на стандартный плеер Twitch";
    disableBtn.addEventListener("click", () => {
      this.actions.onToggleEngine(false);
    });

    footer.append(openCompBtn, disableBtn);
    pop.append(title, grid, sliderRow, footer);

    this.latencyRange = range;
    this.latencyValueEl = sVal;
    return pop;
  }

  private buildCompressorPopover(comp: CompressorSettings): HTMLDivElement {
    const pop = document.createElement("div");
    pop.className = "thp-popover";

    const title = document.createElement("div");
    title.className = "thp-popover-title";
    const titleSpan = document.createElement("span");
    titleSpan.textContent = "FFZ Компрессор звука";
    const redSpan = document.createElement("span");
    redSpan.style.color = "#00e68a";
    redSpan.style.fontSize = "11px";
    redSpan.textContent = comp.enabled ? "0.0 dB" : "Выкл";
    title.append(titleSpan, redSpan);
    pop.appendChild(title);
    this.compReductionEl = redSpan;

    this.compInputs = {};
    this.compLabels = {};

    const specs: Array<{
      key: keyof Omit<CompressorSettings, "enabled">;
      label: string;
      min: number;
      max: number;
      step: number;
      format: (v: number) => string;
    }> = [
      { key: "gain", label: "Gain (усиление)", min: 0, max: 3, step: 0.05, format: (v) => `${Math.round(v * 100)}%` },
      { key: "threshold", label: "Threshold (порог)", min: -100, max: 0, step: 1, format: (v) => `${Math.round(v)} dB` },
      { key: "knee", label: "Knee (колено)", min: 0, max: 40, step: 1, format: (v) => `${Math.round(v)} dB` },
      { key: "ratio", label: "Ratio (сжатие)", min: 1, max: 20, step: 1, format: (v) => `${Math.round(v)}:1` },
      { key: "attack", label: "Attack (атака)", min: 0, max: 1, step: 0.01, format: (v) => `${v.toFixed(2)}с` },
      { key: "release", label: "Release (спад)", min: 0, max: 1, step: 0.01, format: (v) => `${v.toFixed(2)}с` },
    ];

    for (const spec of specs) {
      const row = document.createElement("div");
      row.className = "thp-slider-row";

      const head = document.createElement("div");
      head.className = "thp-slider-head";
      const lbl = document.createElement("span");
      lbl.textContent = spec.label;
      const valEl = document.createElement("span");
      valEl.style.fontWeight = "700";
      valEl.style.color = "#00e68a";
      valEl.textContent = spec.format(comp[spec.key]);
      head.append(lbl, valEl);

      const input = document.createElement("input");
      input.type = "range";
      input.className = "thp-range";
      input.min = String(spec.min);
      input.max = String(spec.max);
      input.step = String(spec.step);
      input.value = String(comp[spec.key]);
      input.addEventListener("input", () => {
        const num = Number.parseFloat(input.value);
        valEl.textContent = spec.format(num);
        this.actions.onCompressorChange({ [spec.key]: num });
      });

      row.append(head, input);
      pop.appendChild(row);
      this.compInputs[spec.key] = input;
      this.compLabels[spec.key] = valEl;
    }

    const actions = document.createElement("div");
    actions.className = "thp-comp-actions";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = `thp-mini-btn${comp.enabled ? " primary" : ""}`;
    toggleBtn.textContent = comp.enabled ? "Компрессор: ВКЛ" : "Компрессор: ВЫКЛ";
    toggleBtn.addEventListener("click", () => {
      const next = !(this.settingsSnapshot?.compressor.enabled ?? false);
      this.actions.onCompressorChange({ enabled: next });
    });
    this.compTogglePopoverBtn = toggleBtn;

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "thp-mini-btn";
    resetBtn.textContent = "Сброс (FFZ)";
    resetBtn.addEventListener("click", () => {
      this.actions.onCompressorChange({
        threshold: FFZ_DEFAULT_COMPRESSOR.threshold,
        knee: FFZ_DEFAULT_COMPRESSOR.knee,
        ratio: FFZ_DEFAULT_COMPRESSOR.ratio,
        attack: FFZ_DEFAULT_COMPRESSOR.attack,
        release: FFZ_DEFAULT_COMPRESSOR.release,
        gain: FFZ_DEFAULT_COMPRESSOR.gain,
      });
      this.showToast("Параметры FFZ сброшены по умолчанию");
    });

    actions.append(toggleBtn, resetBtn);
    pop.appendChild(actions);
    return pop;
  }

  private syncCompressorUi(comp: CompressorSettings): void {
    this.compBtn?.classList.toggle("thp-btn-active", comp.enabled);
    this.gainWrap?.classList.toggle("visible", comp.enabled);
    if (this.gainSliderBar) {
      this.gainSliderBar.value = String(Math.min(2, comp.gain));
    }
    if (this.gainBarText) {
      this.gainBarText.textContent = `${Math.round(comp.gain * 100)}%`;
    }
    if (this.compTogglePopoverBtn) {
      this.compTogglePopoverBtn.classList.toggle("primary", comp.enabled);
      this.compTogglePopoverBtn.textContent = comp.enabled
        ? "Компрессор: ВКЛ"
        : "Компрессор: ВЫКЛ";
    }
    const fmt: Record<string, (v: number) => string> = {
      gain: (v) => `${Math.round(v * 100)}%`,
      threshold: (v) => `${Math.round(v)} dB`,
      knee: (v) => `${Math.round(v)} dB`,
      ratio: (v) => `${Math.round(v)}:1`,
      attack: (v) => `${v.toFixed(2)}с`,
      release: (v) => `${v.toFixed(2)}с`,
    };
    for (const key of Object.keys(fmt) as Array<keyof Omit<CompressorSettings, "enabled">>) {
      if (this.compInputs[key]) this.compInputs[key].value = String(comp[key]);
      if (this.compLabels[key]) this.compLabels[key].textContent = fmt[key](comp[key]);
    }
  }

  private syncTheaterUi(): void {
    if (!this.theaterBtn) return;
    const active = this.actions.isTheaterActive();
    this.theaterBtn.classList.toggle("thp-btn-active", active);
  }

  private syncPipUi(): void {
    if (!this.pipBtn) return;
    const isFs = Boolean(
      this.video && document.fullscreenElement && document.fullscreenElement.contains(this.video)
    );
    const isPip = Boolean(document.pictureInPictureElement);
    this.pipBtn.disabled = isFs;
    this.pipBtn.classList.toggle("thp-btn-active", isPip);
  }

  private renderQualityMenu(qualities: QualityOption[], activeIndex: number): void {
    if (!this.qualityMenu) return;
    const key = qualities.map((q) => `${q.index}:${q.label}`).join("|");
    if (key === this.lastQualitiesKey && activeIndex === this.activeQualityIndex) {
      return;
    }
    this.lastQualitiesKey = key;
    this.activeQualityIndex = activeIndex;
    this.qualityMenu.innerHTML = "";

    const autoItem = document.createElement("button");
    autoItem.type = "button";
    autoItem.className = `thp-menu-item${activeIndex === -1 ? " active" : ""}`;
    const autoLabel = document.createElement("span");
    autoLabel.textContent = "Авто (ABR)";
    autoItem.appendChild(autoLabel);
    if (activeIndex === -1) {
      const check = document.createElement("span");
      check.textContent = "✓";
      autoItem.appendChild(check);
    }
    autoItem.addEventListener("click", () => {
      this.actions.onSelectQuality(-1, "auto");
      this.closePopovers();
    });
    this.qualityMenu.appendChild(autoItem);

    for (const q of qualities) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `thp-menu-item${q.index === activeIndex ? " active" : ""}`;
      const labelSpan = document.createElement("span");
      labelSpan.textContent = q.label.replace("(Source)", "(Источник)");
      item.appendChild(labelSpan);
      if (q.index === activeIndex) {
        const checkSpan = document.createElement("span");
        checkSpan.textContent = "✓";
        item.appendChild(checkSpan);
      }
      item.addEventListener("click", () => {
        const pref: QualityPreference | undefined = q.isSource
          ? "source"
          : q.height === 1080
            ? "1080p60"
            : q.height === 720
              ? "720p60"
              : undefined;
        this.actions.onSelectQuality(q.index, pref);
        this.closePopovers();
      });
      this.qualityMenu.appendChild(item);
    }
  }

  private syncVolumeUi(): void {
    if (!this.video) return;
    if (this.muteBtn) {
      this.muteBtn.innerHTML =
        this.video.muted || this.video.volume === 0 ? SVG_VOL_MUTE : SVG_VOL_ON;
    }
    if (this.volSlider) {
      this.volSlider.value = String(this.video.muted ? 0 : this.video.volume);
    }
  }

  private syncPopoverStates(): void {
    const statsOpen = Boolean(this.statsPopover?.classList.contains("open"));
    const qualityOpen = Boolean(this.qualityMenu?.classList.contains("open"));
    if (this.gearBtn) {
      this.gearBtn.classList.toggle("thp-btn-open", statsOpen);
      this.gearBtn.setAttribute("aria-expanded", String(statsOpen));
    }
    if (this.qualityBtn) {
      this.qualityBtn.classList.toggle("thp-btn-open", qualityOpen);
      this.qualityBtn.setAttribute("aria-expanded", String(qualityOpen));
    }
  }

  private closePopovers(): void {
    this.statsPopover?.classList.remove("open");
    this.compPopover?.classList.remove("open");
    this.qualityMenu?.classList.remove("open");
    this.syncPopoverStates();
  }

  private makeBtn(title: string, html: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "thp-btn";
    btn.title = title;
    btn.innerHTML = html;
    btn.addEventListener("click", onClick);
    return btn;
  }
}

function formatQualityPillLabel(label: string): string {
  return label
    .replace("(Source)", "(ИСТОЧНИК)")
    .replace("Auto", "АВТО")
    .toUpperCase();
}

function formatHms(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
}

function formatShortOffset(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function formatOffsetColon(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `0:${pad(mins)}:${pad(secs)}`;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}
