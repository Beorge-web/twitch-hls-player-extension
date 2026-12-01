# Twitch Resilient HLS Player

A Chrome Extension (Manifest V3) that seamlessly replaces the live video playback engine on Twitch with a locally bundled [`hls.js`](https://github.com/video-dev/hls.js) engine and a custom **`ResilientHlsLoader`** — keeping the rest of Twitch completely intact (chat, FrankerFaceZ, 7TV, SPA navigation, VODs/Clips on the native player, Twitch Turbo, and compatibility with `twitch-anti-spoiler-extension`).

## Problem & Goal

Twitch's default player can get stuck for 10–20 seconds when a CloudFront HLS segment stalls mid-transfer (after returning `HTTP 200`), causing playhead rebuffering, quality drops down to `160p`, and live latency ballooning to 20–25+ seconds.

This extension solves mid-stream segment stalls while keeping latency tight:

- **Low latency window (`2.0s – 5.0s`, default `3.5s`):** Tracks real broadcaster latency via `#EXT-X-PROGRAM-DATE-TIME`, smoothly trims drift (`1.03x` / `1.06x`), and preserves a safe buffer floor so latency never bloats to 25s.
- **Byte-level `ReadableStream` Stall-Watchdog + Parallel Hedged Retries:** Monitors incoming bytes on every segment (`~900ms` silence threshold, configurable `700–1200ms`) and playlist (`~800ms`, configurable `600–1000ms`). If a transfer stalls mid-stream or on TTFB, a fresh parallel request (`cache: "no-store"`) is launched immediately; the first complete response wins and the hung request is aborted.
- **Automatic Edge-Node Switching:** Tracks a sliding health window on the active playlist edge node (e.g., `eun11`, `eun12`, `eun13`). When sustained degradation is detected, it blacklists the degraded node and probes `usher.ttvnw.net` for a healthier edge session.
- **Quality Lock:** Locks your chosen quality level (default `Source / 1080p60`) to prevent sudden drops to `160p`.
- **Live DVR / Rewind:** When a live stream has VOD archiving enabled (`archiveVideo`), renders Twitch's purple timeline bar with live uptime and allows scrubbing backward in the live recording (or seeking ±10s with `←`/`→`), with one-click return to **LIVE** (`2–5s` latency).
- **Native-Layout Controls + FFZ Features:**
  - Familiar Twitch control bar layout (Pause, Volume + scroll-wheel adjust, FFZ Audio Compressor + Gain, Quality pill, Clip `Alt+X`, Settings gear, Theater Mode `Alt+T`, Reset Player / Switch Node, Picture-in-Picture, Fullscreen `F`).
  - Built-in **Web Audio Compressor & Post-Gain** (`DynamicsCompressorNode` + `GainNode`, matching FrankerFaceZ defaults: `-50 dB` threshold, `40 dB` knee, `12:1` ratio, `0s` attack, `0.25s` release, up to `300%` gain) with right-click tuning popover and live gain-reduction meter.
  - One-click fallback to Twitch's native player at any time.
- **Popup Telemetry & Drop Log:** Two-tab extension popup with live telemetry (**Overview**) and a timestamped **Drop / Rescue Log** tab showing watchdog triggers, hedged wins, edge-node switches, and stalls.
- **Zero Duplicate Traffic:** Pauses and hides Twitch's native `<video>` via its React `mediaPlayerInstance` without removing Twitch's React DOM tree, preventing background duplicate segment downloads while keeping VODs, Clips, offline pages, and non-channel routes untouched.

## How It Works

```text
www.twitch.tv/<channel>
  ├── MAIN World (document_start)
  │   ├── TwitchInterceptor      → Passively captures in-memory PlaybackAccessToken & headers
  │   ├── UsherClient            → Fetches live master M3U8 (node-avoidance) & DVR VOD M3U8
  │   ├── HlsPlayerEngine        → hls.js + ResilientHlsLoader + NodeHealthTracker + LatencyGuard
  │   ├── AudioCompressor        → Web Audio DynamicsCompressorNode + GainNode (FFZ pipeline)
  │   ├── NativePlayerGuard      → Pauses/hides native IVS player & controls native Theater Mode
  │   ├── AntiSpoilerCompat      → Exposes MAIN-world synthetic React fiber latency telemetry
  │   └── PlayerUi               → Native-styled light-DOM <video>, DVR seekbar, HUD & hotkeys
  ├── ISOLATED World (content)   → Bridges chrome.storage.local & popup commands via postMessage
  ├── Service Worker (background)→ Initializes defaults & updates tab action badge
  └── Popup                      → Overview (telemetry & settings) + Drop Log tab
```

### Privacy & Security

- All Twitch session headers and `PlaybackAccessToken` values are kept **strictly in memory** inside the page session — never logged, never persisted to storage, and never sent to any third-party server.
- Works transparently over whatever network or proxy Chrome is already configured to use (no hardcoded proxies or external CDNs; `hls.js` is bundled locally).
- Does **not** block ads, spoof embed clients, or bypass subscriptions/paywalls — it uses your existing browser session with standard `playerType: "site"` playback.

## Installation (Load Unpacked)

1. Install dependencies and build `dist/`:
   ```bash
   npm install
   npm run build
   ```
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the generated `dist/` folder.

## Development & Testing

```bash
# Type-check with TypeScript (strict mode)
npm run typecheck

# Run Vitest unit tests (stall-watchdog, hedged retry, node health, latency, routes, compressor, anti-spoiler compat)
npm test

# Production MV3 bundle -> dist/
npm run build

# End-to-end live Chrome CDP + Chaos stall-injection verification
# (Optional: set CHROME_PROXY=http://127.0.0.1:PORT or CHROME_PATH if needed)
npm run verify:chrome
```

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Space` / `K` | Play / Pause |
| `M` | Mute / Unmute |
| `C` | Toggle FFZ Audio Compressor |
| `Alt + T` | Toggle Theater Mode |
| `Alt + X` | Create Clip |
| `F` | Toggle Fullscreen |
| `←` / `J`, `→` / `L` | Rewind / Forward 10s (when Live DVR is available) |
| Mouse Wheel | Adjust Volume (±5%) over video |

## Disclaimer

This is an unofficial, independent browser extension intended to improve HLS playback reliability on Twitch. It is not affiliated with, endorsed by, or sponsored by Twitch Interactive, Inc.
