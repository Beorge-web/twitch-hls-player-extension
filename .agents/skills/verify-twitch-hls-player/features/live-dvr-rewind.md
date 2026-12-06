# Live DVR rewind

Live DVR rewind displays Twitch's purple live timeline bar when the active stream has VOD archiving enabled, lets the user rewind into the live recording, and returns to low-latency live playback with one click.

## Sub-features

- `dvr-timeline-visible` renders `.thp-timeline-section.available` with stream uptime and `[data-thp-btn="live-badge"]` only when `dvrAvailable: true`.
- `dvr-rewind-keyboard` steps backward by 10 seconds with `ArrowLeft` (or `J`) and switches to `dvrActive: true` (`node: "dvr"`).
- `dvr-return-live` clicks `[data-thp-btn="live-badge"]` to return to low-latency live HLS (`dvrActive: false`).

## How to get to it (user POV)

- Hover over the player on a live stream with VOD archiving enabled to see the purple seekbar above the controls.
- Click or drag `[data-thp-seekbar="true"]`, or press `ArrowLeft`/`J` (`-10s`) and `ArrowRight`/`L` (`+10s`).
- Click `[data-thp-btn="live-badge"]` to return to live.

## Driving it with verify-cli

Preconditions:

- Active live playback on a channel from `discover` that reports `"hasDvr": true` and `"dvrLengthSec" > 120`.
- `state` confirms `telemetry.dvrAvailable: true` and `ui.seekbarAvailable: true`.

- **Rewind via keyboard and step forward.** Press `ArrowLeft` twice using `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs key --run-id <run-id> --key ArrowLeft`. Wait 3 seconds and capture `save-state --name dvr-rewound` and `screenshot --name dvr-rewound`. Output confirms `telemetry.dvrActive: true`, `telemetry.node: "dvr"`, `video.readyState >= 3`, and `ui.liveBadgeText` indicates behind-live state. Press `ArrowRight` once (`key --key ArrowRight`) and verify `video.currentTime` advances by ~10s while staying in DVR mode.
- **Seekbar interaction & return to live.** Confirm the seekbar is interactive (`ui.seekbarAvailable: true`), then click the live badge with `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '[data-thp-btn="live-badge"]'`. Wait 4 seconds and capture `save-state --name dvr-returned-live`. Output confirms `telemetry.dvrActive: false`, `telemetry.status: "playing"`, `video.readyState >= 3`, and `telemetry.node` is a live edge node (not `"dvr"`).

## Gotchas

- Streams without VOD archiving enabled have `telemetry.dvrAvailable: false` and intentionally hide the seekbar (`ui.seekbarAvailable: false`). Pick a channel with `hasDvr: true` from `discover`; if none are available, report the DVR journey as a failure citing the unmet precondition (`dvrAvailable: false`).
- Seeking within 12 seconds of the live edge intentionally stays in (or returns to) low-latency live mode instead of entering DVR mode, so press `ArrowLeft` at least twice (`-20s`) to enter DVR.
