# Live playback & takeover

Live playback & takeover replaces Twitch's live player with the bundled HLS engine on live channel routes, holds a tight latency window without stalling, suppresses duplicate native playback, and cleanly disengages on non-live routes or when disabled.

## Sub-features

- `takeover-live` mounts `[data-thp-root="true"]` and plays live video via `video[data-thp-video="true"]` while keeping Twitch's native `<video>` paused and hidden.
- `latency-window` holds controllable latency near the configured 2.0–5.0s target and does not lock `playbackRate` at `1.06` when a broadcaster has stream delay or PC clock skew.
- `spa-switch-and-teardown` switches cleanly between two live channels and fully unmounts on non-live routes (`/directory`, `/videos/...`).
- `native-fallback` disables the HLS engine from the Settings popover and restores it via the re-enable pill.

## How to get to it (user POV)

- Navigate directly to `https://www.twitch.tv/<channel>` for any live channel.
- Navigate via Twitch SPA between channels or to `/directory`.
- Open the player Settings gear (`[data-thp-btn="settings"]`) and click `[data-thp-btn="engine-toggle"]` to disable; click `.thp-reenable-pill` to re-enable.

## Driving it with verify-cli

Preconditions:

- Isolated Chrome session started via `verify-cli.mjs start --run-id <run-id> --build`.
- `verify-cli.mjs doctor --run-id <run-id>` reports `"ok": true` and `"versionMatch": true`.
- Two live channels `<ch1>` and `<ch2>` discovered via `verify-cli.mjs discover --run-id <run-id>`.

- **Open live channel.** Navigate to `<ch1>`. Run `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs goto --run-id <run-id> --url https://www.twitch.tv/<ch1> --wait-playing`. Output shows `telemetry.status: "playing"`, `video.readyState >= 3`, `video.paused: false`, and all `nativeVideos` entries have `paused: true` and `visibleRects: 0`.
- **Confirm smooth playback & latency.** Wait 4 seconds and capture state. Run `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs save-state --run-id <run-id> --name takeover-steady` and `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs screenshot --run-id <run-id> --name takeover-steady`. `video.currentTime` and `video.totalVideoFrames` advanced, `ui.pillText` displays `<node> · <lat>с` without runaway delay text, and `video.playbackRate` settles at `1` once inside target latency.
- **Toggle native fallback and re-enable.** Open Settings and disable the engine. Run `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '[data-thp-btn="settings"]'` and `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '[data-thp-btn="engine-toggle"]'`. State shows `telemetry.status: "disabled"`, `ui.hasRoot: false`, and `ui.hasReenablePill: true`. Re-enable with `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '.thp-reenable-pill'`. HLS playback resumes.
- **Switch channel via SPA and tear down on non-live route.** Switch via Twitch SPA to `<ch2>` with `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs spa-goto --run-id <run-id> --path /<ch2> --wait-playing`. Confirm `telemetry.channel: "<ch2>"` and `telemetry.status: "playing"`. Then navigate via SPA to `/directory` with `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs spa-goto --run-id <run-id> --path /directory`. State shows `ui.hasRoot: false`, `video: null`, and `telemetry.active: false`.

## Gotchas

- Broadcasters with stream delay (or machines with clock skew) can have a large raw `telemetry.broadcasterLatencySec` even when the player sits right at the live edge (`liveEdgeLatencySec ~ 5s`). Assert on `ui.pillText` and `video.playbackRate === 1` rather than assuming raw `broadcasterLatencySec < 6`.
- Offline channels intentionally disengage the engine (`telemetry.status: "offline"`). Always pick channels from `discover` immediately before navigating.
