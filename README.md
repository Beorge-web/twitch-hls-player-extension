# Twitch Resilient HLS Player

A Chrome Extension (Manifest V3) that seamlessly replaces the live video playback engine on Twitch with a locally bundled [`hls.js`](https://github.com/video-dev/hls.js) engine and a custom **`ResilientHlsLoader`** — keeping the rest of Twitch completely intact (chat, FrankerFaceZ, 7TV, SPA navigation, VODs/Clips on the native player, and Twitch Turbo).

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

## Why It Works: Completed HLS vs. Twitch Prefetch (Benchmark)

Even when the popup **Drop Log** shows `0` rescued stalls, playback is often dramatically more stable than Twitch's native player. A **two-layer** mechanism explains why:

1. **Layer 1 — Completed 2s `#EXTINF` Segments vs. `#EXT-X-TWITCH-PREFETCH` (primary win):**
   Twitch's native Amazon IVS player fetches in-progress `#EXT-X-TWITCH-PREFETCH` chunks while the broadcaster's segment is still being encoded and trickled out. Each prefetch request stays open for `3.4s – 4.0s` with long pauses between chunks, leaving the connection highly exposed to CDN/TCP jitter and triggering aggressive ABR downgrades (`720p` / `160p`) or 10–20s hangs.
   This extension's `hls.js` engine fetches **already-completed 2-second `#EXTINF` segments** from CDN edge cache in short, full-bandwidth bursts (`~107 ms` median) while still holding live latency at **`2.9s – 4.5s`** and locking **`1080p60 (Source)`**.
2. **Layer 2 — `ResilientHlsLoader` + `NodeHealthTracker` (safety net):**
   Whenever a completed segment or CDN edge *does* stall mid-transfer (`> 900 ms` without incoming bytes), the byte-level stall watchdog fires a parallel `cache: "no-store"` hedged retry and automatically switches off degraded edge nodes before the buffer drains.

### 3-Minute Paired Benchmark (Same Live 1080p60 Stream, Same Edge Node `eun11`)

Measured simultaneously over **180 seconds** against the same `1080p60 (Source)` media playlist on edge node `eun11` (`171` playlist polls, `p50 = 91 ms`, `p95 = 124 ms`; ~1.8 MB per 2s `.ts` segment):

| Metric | Completed 2s `#EXTINF` Segments (`hls.js`) | `#EXT-X-TWITCH-PREFETCH` Chunks (Native IVS) | Difference |
| --- | --- | --- | --- |
| Segments measured (OK / Errors) | `89` (`89` / `0`) | `78` (`78` / `0`) | — |
| Average segment size | `1,760 KB` | `1,882 KB` | ~1× |
| **TTFB (p50 / p95)** | **`79 ms` / `98 ms`** | **`1,527 ms` / `2,013 ms`** | **~19× / ~21× faster** |
| **Total download (p50 / p95 / p99 / max)** | **`107 ms` / `352 ms` / `859 ms` / `1,003 ms`** | **`3,441 ms` / `3,915 ms` / `3,967 ms` / `4,014 ms`** | **~32× faster (p50)** |
| **Max inter-byte gap (p50 / p95 / max)** | **`3 ms` / `28 ms` / `153 ms`** | **`181 ms` / `312 ms` / `356 ms`** | **~60× tighter (p50)** |
| Transfers taking `> 1.0 s` | `1 / 89` (`1.1%`) | `78 / 78` (`100%`) | — |
| Transfers taking `> 2.5 s` | `0 / 89` (`0%`) | `77 / 78` (`98.7%`) | — |

In a companion **75-second simultaneous 3-way browser A/B/C run** on the same live 1080p60 stream, Twitch's native IVS player auto-downgraded to **`1280×720`**, whereas both plain `hls.js` (`3.5s – 4.5s` latency) and **Twitch Resilient HLS Player** (tightly locked at **`~2.9s`** latency via `LatencyGuard`) sustained **`1920×1080 (Source)`** with **`0` stalls** and `~102–117 ms` median segment downloads.

## How It Works

```text
www.twitch.tv/<channel>
  ├── MAIN World (document_start)
  │   ├── TwitchInterceptor      → Passively captures in-memory PlaybackAccessToken & headers
  │   ├── UsherClient            → Fetches live master M3U8 (node-avoidance) & DVR VOD M3U8
  │   ├── HlsPlayerEngine        → hls.js + ResilientHlsLoader + NodeHealthTracker + LatencyGuard
  │   ├── AudioCompressor        → Web Audio DynamicsCompressorNode + GainNode (FFZ pipeline)
  │   ├── NativePlayerGuard      → Pauses/hides native IVS player & controls native Theater Mode
  │   ├── PlayerTelemetryBridge  → Exposes standard live latency metadata on the <video> element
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

# Run Vitest unit tests (stall-watchdog, hedged retry, node health, latency, routes, compressor)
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
