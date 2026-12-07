# Background tab & sleep stability

Background tab & sleep stability ensures temporary tab switches never interrupt or reload an actively playing stream, background-opened channels start smoothly once revealed, Chrome tab freeze/sleep resumes playback automatically, and explicit user pauses are respected.

## Sub-features

- `tab-switch-no-reload` switches away to another tab and returns without triggering `Восстановление потока`, node switches, or unwanted seeks.
- `tab-freeze-recovery` resumes smooth 60fps playback (`video.paused: false`, advancing `totalVideoFrames`) after Chrome freezes/sleeps a hidden tab.
- `background-open-reveal` starts playback promptly when a live channel is opened in a background tab and then activated.
- `user-pause-preserved` keeps `video.paused: true` across tab hide and freeze when the user explicitly paused the stream.

## How to get to it (user POV)

- Switch from the Twitch tab to another browser tab, wait, and switch back.
- Let Chrome put a hidden Twitch tab to sleep (Memory Saver / Tab Freeze) and switch back to it.
- Middle-click a live channel to open it in a background tab, then switch to that tab.
- Click the player to pause, switch tabs, and return.

## Driving it with verify-cli

Preconditions:

- Isolated Chrome session started **without** `--disable-throttling` so real background timer throttling is active.
- Active live playback on `<channel>` (`telemetry.status: "playing"`, `video.paused: false`).

- **Short & medium tab switches (zero reloads).** Hide the tab for 5 seconds and return:
  1. `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs tab-hide --run-id <run-id>`
  2. Wait 5 seconds, then `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs tab-show --run-id <run-id>`
  3. Wait 4 seconds, then `save-state --name after-tab-switch`.
  Verify `video.paused: false`, `video.readyState >= 3`, `telemetry.nodeSwitches: 0`, and `telemetry.recentLogs` has no `Восстановление потока` entry.
- **Tab Freeze / sleep recovery.** Freeze the hidden tab for 20 seconds and wake it:
  1. `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs tab-hide --run-id <run-id> --freeze`
  2. Wait 20 seconds, then `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs tab-show --run-id <run-id> --unfreeze`
  3. Wait 3 seconds, capture `save-state --name after-freeze-t1`, wait 4 more seconds, capture `save-state --name after-freeze-t2` and `screenshot --name after-freeze`.
  Verify `video.paused: false`, `video.readyState >= 3`, `video.currentTime` increased by `>= 3s`, and `video.totalVideoFrames` increased by `>= 100`.
- **Respect explicit user pause across freeze.** Pause via `.thp-click-layer`, freeze 10 seconds, unfreeze and show:
  1. `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '.thp-click-layer'`
  2. `tab-hide --freeze`, wait 10 seconds, `tab-show --unfreeze`, wait 3 seconds, `save-state --name after-user-pause-freeze`.
  Verify `video.paused: true` (manual pause was not overridden).
- **Background-opened channel.** Run `open-bg --url https://www.twitch.tv/<channel>`, wait 8 seconds, then `activate-tab --target-id <returnedTargetId>`, wait 4 seconds, and run `state --target-id <returnedTargetId>`. Verify `telemetry.status: "playing"`, `video.paused: false`, and `video.readyState >= 3`.
- **Automated Worker MSE & fault-injection suite (`npm run verify:bg`).** Run `npm run verify:bg` to prove in real Chrome (silent `--mute-audio`, real throttling & window occlusion enabled) that Dedicated Worker MSE (`isWorkerMseActive: true`, `video.srcObject === MediaSourceHandle`) stays active, survives a 6.0-second complete main-thread freeze while continuing to fetch/transmux/append segments with zero `waiting`/`emptied` events, plays cleanly through 18s untouched (no CDP attached) under heavy foreground scrolling/canvas GPU load, rescues hidden 15s segment stalls via hedged retries, recovers from hidden playlist 403 expiration, and returns to visible with instant HUD mousemove response and 60fps frames.

## Gotchas

- Never pass `--disable-throttling` when verifying this feature; background timer throttling must stay enabled to match real browser behavior.
- Always pair `tab-hide --freeze` with `tab-show --unfreeze`, otherwise the tab stays frozen even after activation.
