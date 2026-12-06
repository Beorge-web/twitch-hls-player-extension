# Twitch Resilient HLS Player verification map

This directory is the maintained source for verifying user-facing behavior of the Twitch Resilient HLS Player Chrome MV3 extension. Read this index first, then follow the matching feature recipe.

## Baseline preconditions

- Build the extension and start an isolated Chrome session with `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs start --run-id <run-id> --build`.
- Run `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs doctor --run-id <run-id>` and require `"ok": true` and `"versionMatch": true`.
- Pick an active live Twitch channel via `discover --run-id <run-id>` (never hardcode a streamer login, since live status changes).
- Never drive a Chrome instance or profile not created by this verification run.

## Driving conventions

- Start each recipe from a live channel in active playback (`goto --wait-playing`) unless its preconditions state otherwise.
- Prefer stable `data-thp-btn`, `data-thp-video`, `data-thp-root`, and `data-thp-seekbar` handles or real keyboard events over coordinates.
- Run all browser actions through `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs`.
- Keep `.verify-artifacts/<run-id>/` intact during `cleanup`.

## Proof and skip reporting

- Capture before/after state snapshots (`save-state`) and visual screenshots (`screenshot`) for every verified journey.
- Verify real playback progression (`video.currentTime` and `video.totalVideoFrames` increasing) and native player suppression (`nativeVideos` all `paused: true` and `visibleRects: 0`).
- Record the exact feature ID and entry point used with each artifact.
- If a channel lacks a precondition (for example `dvrAvailable: false`), pick another channel from `discover` with `hasDvr: true`; if none meet the precondition, report the journey as a failure citing the unmet precondition. Never weaken assertions to make a check pass.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing user-visible behavior, followed by four H2 sections in this order:

1. `Sub-features` lists short IDs with one line per behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify-cli` starts with `Preconditions:` and pairs each user action with an exact command and observable result.
4. `Gotchas` lists real traps that can invalidate a verification run.

## Features

- [Live playback & takeover](./live-playback-and-takeover.md) covers live HLS takeover, native IVS suppression, latency normalization (including stream-delay channels), SPA navigation, and native fallback.
- [Player controls & audio](./player-controls-and-audio.md) covers play/pause, volume/mute, FFZ Web Audio compressor and gain, quality lock, theater mode, and keyboard shortcuts.
- [Live DVR rewind](./live-dvr-rewind.md) covers the purple live DVR seekbar, rewinding into the live VOD archive, relative keyboard seeking, and returning to live.
- [Resilience & popup telemetry](./resilience-and-node-switch.md) covers manual player reset/node switch, 15s mid-stream stall hedged retries, automatic node switching under burst degradation, and the extension popup.
- [Background tab & sleep stability](./background-tab-and-sleep.md) covers background-opened tabs, zero-reload tab switching, automatic recovery after Chrome tab freeze/sleep, and respecting explicit user pauses.
