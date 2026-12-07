---
name: verify-twitch-hls-player
description: "Verify the Twitch Resilient HLS Player Chrome MV3 extension end-to-end in a real isolated Chromium/Chrome browser against live Twitch streams. Use when proving playback takeover, player controls, audio compressor, Live DVR rewind, stall resilience, popup telemetry, or background-tab/sleep stability."
---

# Verify Twitch Resilient HLS Player

Drive the built Manifest V3 Chrome extension (`dist/`) in an isolated Chromium/Chrome instance with real Twitch live streams, inspect DOM controls, telemetry, and media state, and capture screenshots plus JSON state proofs.

Read [features/README.md](./features/README.md) first to pick the exact feature recipe and proof requirements.

## Prerequisites

- Node.js >= 22 (provides native `fetch` and `WebSocket` used by the helper CLI).
- A local Chrome or Chromium binary (auto-detected on Windows, macOS, and Linux, or set `CHROME_PATH` / `--chrome <path>`).
- Network access to `https://www.twitch.tv`, `https://gql.twitch.tv`, and `https://*.ttvnw.net` (pass `--proxy <url>` or set `CHROME_PROXY` only if your environment requires an HTTP proxy).
- Run `npm run typecheck` and `npm test` before browser verification to rule out unit/type regressions early.

## Launch

Build the extension and launch a disposable, isolated browser instance with a unique `--run-id`. Background timer throttling stays enabled by default so background-tab and sleep journeys match real browser behavior, and `--mute-audio` is always enabled so live stream audio never plays through the user's speakers (while `<video>.muted`, `AudioContext`, and background playback stay fully active).

```bash
node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs start --run-id <run-id> --build
```

Optional flags:
- `--chrome <path>` — explicit Chrome/Chromium binary path (otherwise auto-detected or read from `CHROME_PATH`).
- `--proxy <url>` — optional HTTP proxy (otherwise read from `CHROME_PROXY` if set).
- `--disable-throttling` — disable background timer throttling only when running dedicated high-frequency chaos benchmarks.
- `--visible` — open the browser window on-screen instead of off-screen.

**Ready signal:** stdout prints JSON with `"ok": true`, `pid`, `port`, `extensionId`, `manifestVersion`, `mainTargetId`, `bgTabId`, and `artifactDir` after `dist/` is loaded via CDP `Extensions.loadUnpacked` and the MAIN-world content script initializes on `https://www.twitch.tv/directory/all`.

**Isolation:** each `--run-id` gets its own disposable `userDataDir` in the OS temp directory, its own free CDP port, and its own `.verify-artifacts/<run-id>/` directory. Never drive a browser instance not started by this run.

**Single-shot shell runners:** if your command runner terminates background child processes when a command exits, run `start`, `doctor`, your drive commands, and `cleanup` (inside a `try/finally` or `trap`) within the same shell invocation.

## Doctor

Run this read-only check before driving features or whenever behavior looks unexpected:

```bash
node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs doctor --run-id <run-id>
```

Require `"ok": true`, `"pidAlive": true`, `"versionMatch": true`, `"buildMatch": true` (`loadedDistHash === currentDistHash`), and `"hasDebugHandle": true` when on a `twitch.tv` page. If `versionMatch` or `buildMatch` is `false`, run `cleanup` and re-run `start --build`.

## Drive

Use the repository-owned CLI helper with stable handles (`data-thp-btn`, `data-thp-video`, `data-thp-root`, `data-thp-seekbar`) and real keyboard events rather than coordinates or internal setters:

- **Discover live channels (including DVR availability):**
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs discover --run-id <run-id> --count 6
  ```
- **Navigate and wait for active HLS playback (full load or Twitch SPA route change):**
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs goto --run-id <run-id> --url https://www.twitch.tv/<channel> --wait-playing
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs spa-goto --run-id <run-id> --path /<channel2> --wait-playing
  ```
- **Read full player, DOM, native-guard, and telemetry state:**
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs state --run-id <run-id>
  ```
- **Click a real UI control:**
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '[data-thp-btn="compressor"]'
  ```
- **Adjust a range slider (`input` + `change`):**
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs set-range --run-id <run-id> --selector '.thp-vol-slider' --value 0.5
  ```
- **Send a real keyboard shortcut (`Space`, `m`, `c`, `f`, `ArrowLeft`, `ArrowRight`, or `--alt` for `Alt+t`):**
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs key --run-id <run-id> --key t --alt
  ```
- **Background tab switching & Tab Freeze (sleep):**
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs tab-hide --run-id <run-id> --freeze
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs tab-show --run-id <run-id> --unfreeze
  ```
- **Open a channel in a background tab (middle-click simulation) and reveal it:**
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs open-bg --run-id <run-id> --url https://www.twitch.tv/<channel>
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs activate-tab --run-id <run-id> --target-id <targetId>
  ```
- **Inspect the extension popup UI:**
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs open-popup --run-id <run-id> --screenshot popup
  ```
- **Run the built-in full chaos + live integration suite (optional end-to-end regression):**
  ```bash
  npm run verify:chrome
  ```

## Evidence

Proof artifacts are stored in `.verify-artifacts/<run-id>/` (gitignored) and survive cleanup.

- Capture PNG screenshots:
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs screenshot --run-id <run-id> --name <label>
  ```
- Save JSON state snapshots:
  ```bash
  node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs save-state --run-id <run-id> --name <label>
  ```

**Proof standards:**
- Exercise the real user entry points (DOM clicks, range inputs, keyboard shortcuts, tab switching, popup UI), not private setters.
- Capture both the action and the resulting state (before/after JSON snapshots plus screenshots showing the rendered player/HUD or popup).
- Verify side effects alongside visible UI: native Twitch `<video>` remains paused and hidden (`visibleRects: 0`, `paused: true`), decoded frames (`video.totalVideoFrames`) and `video.currentTime` advance, and `telemetry.recentLogs` contain no unintended reloads or errors.
- Record the channel used, feature IDs, and any skipped paths with the exact unmet precondition (for example, if a chosen channel has VOD archiving disabled for Live DVR).

## Cleanup

Always tear down the browser instance after every run — including failed iterations:

```bash
node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs cleanup --run-id <run-id>
```

Cleanup kills only the exact Chrome PID recorded for `<run-id>`, deletes its disposable `userDataDir` and temporary session JSON, and leaves `.verify-artifacts/<run-id>/` intact. Never kill Chrome by process name.

## Helpers

- [scripts/verify-cli.mjs](./scripts/verify-cli.mjs) — cross-platform CDP driver for starting, checking, driving, capturing evidence from, and cleaning up isolated Chrome runs with `dist/` loaded unpacked.
- [scripts/verify-chrome-live.mjs](../../../scripts/verify-chrome-live.mjs) — repository-owned automated live + 15s stall-injection chaos suite (`npm run verify:chrome`).
