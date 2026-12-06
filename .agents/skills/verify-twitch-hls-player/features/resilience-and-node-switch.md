# Resilience & popup telemetry

Resilience & popup telemetry protects playback against mid-stream CDN stalls with byte-level watchdogs and parallel hedged retries, switches away from degraded edge nodes, and surfaces live metrics and drop logs in the extension popup.

## Sub-features

- `manual-reset` single-clicks `[data-thp-btn="reset"]` to perform a full FFZ player reset (fresh token/edge session, DVR exit, live edge resync).
- `popup-telemetry` renders live channel, node, latency, buffer, quality, hedged wins, drop log, and explicit startup error + retry button inside `src/popup/popup.html`.
- `chaos-hedged-retry` rescues injected 15-second mid-stream CloudFront segment stalls in under 2 seconds with zero playback `waiting` stalls.
- `auto-node-switch` automatically switches edge nodes under burst segment degradation and recovers playback.

## How to get to it (user POV)

- Click the Reset Player button (`[data-thp-btn="reset"]`) in the player HUD.
- Open the extension toolbar popup (`chrome-extension://<extensionId>/src/popup/popup.html`) and switch between **Обзор** and **Лог дропов**.

## Driving it with verify-cli

Preconditions:

- Active live playback on `<channel>` (`telemetry.status: "playing"`, `video.readyState >= 3`).

- **Manual reset / node switch.** Capture baseline `state` (`switchesBefore = telemetry.nodeSwitches`), then click reset: `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '[data-thp-btn="reset"]'`. Wait 5 seconds and run `save-state --name after-reset`. `telemetry.nodeSwitches` incremented by 1, `telemetry.status: "playing"`, and `video.readyState >= 3`.
- **Inspect extension popup.** Run `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs open-popup --run-id <run-id> --screenshot popup-overview`. Output shows `enabledChecked: true`, non-empty `node`, `latency`, `buffer`, `quality`, and saves `.verify-artifacts/<run-id>/popup-overview.png`.
- **Full chaos stall-injection & auto-switch suite.** Run the repository's integrated chaos script: `npm run verify:chrome`. Wait for exit code `0` and confirm output reports `>= 2` hedged wins rescuing 15s stalls with `0` `waitingEvents`, followed by automatic edge node switch recovery.

## Gotchas

- `open-popup` opens `popup.html` in a background tab while keeping the Twitch tab active in `currentWindow` so `chrome.tabs.query({ active: true, currentWindow: true })` queries the real Twitch tab; do not manually switch away from the Twitch tab before running `open-popup`.
- `npm run verify:chrome` spawns its own isolated Chrome instance and tears it down on exit; do not run it concurrently against the same profile.
