# Player controls & audio

Player controls & audio provides native-layout Twitch controls including play/pause, volume and mute, FFZ Web Audio dynamic range compression with gain, quality locking, theater mode, and keyboard shortcuts.

## Sub-features

- `play-pause` pauses and resumes live playback via button click, video click layer, or `Space`/`K`.
- `volume-mute` updates `<video>` volume and mute state via slider, mute button, or `M`.
- `audio-compressor` toggles the Web Audio `DynamicsCompressorNode` + `GainNode` pipeline via toolbar button or `C` and reveals the gain slider.
- `quality-lock` opens the quality menu and smoothly switches/locks the chosen rendition without flushing the active buffer.
- `settings-popover-state` highlights `[data-thp-btn="settings"]` (`.thp-btn-open` and `aria-expanded="true"`) while open and clears on `Escape` or click outside.
- `status-pill-snap` clicks `.thp-pill` to snap directly to live without opening settings, and shows catch-up rate (`1.03x`/`1.06x`) when accelerating.
- `clip-creation` triggers Twitch `CreateClip` GQL from `[data-thp-btn="clip"]` or `Alt+X` with clear logged-out/disabled feedback.
- `theater-mode` toggles Twitch's native theater layout via button click or `Alt+T`.

## How to get to it (user POV)

- Click HUD controls: `[data-thp-btn="play"]`, `[data-thp-btn="mute"]`, `[data-thp-btn="unmute-banner"]`, `.thp-vol-slider`, `[data-thp-btn="compressor"]`, `.thp-gain-slider`, `.thp-pill`, `[data-thp-btn="quality"]`, `[data-thp-btn="clip"]`, `[data-thp-btn="settings"]`, `[data-thp-btn="theater"]`.
- Press keyboard shortcuts while focus is outside chat inputs: `Space`, `k`, `m`, `c`, `Alt+t`, `Alt+x`, `Escape`.

## Driving it with verify-cli

Preconditions:

- Active live playback on `<channel>` (`telemetry.status: "playing"`, `video.readyState >= 3`).

- **Play/Pause via click layer & button.** Run `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '.thp-click-layer'`, then `state`. `video.paused` becomes `true`. Resume with `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '[data-thp-btn="play"]'`. `video.paused` returns to `false`.
- **Volume & Mute.** Set volume to 40% via `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs set-range --run-id <run-id> --selector '.thp-vol-slider' --value 0.4`. State confirms `video.volume: 0.4` and `video.muted: false`. Press `m` via `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs key --run-id <run-id> --key m`. `video.muted` toggles to `true`; press `m` again to unmute.
- **FFZ Audio Compressor & Gain.** Toggle ON with `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '[data-thp-btn="compressor"]'`, then raise post-gain to 150% via `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs set-range --run-id <run-id> --selector '.thp-gain-slider' --value 1.5` and save proof with `save-state --name controls-compressor-on` and `screenshot --name controls-compressor-on`. State shows `telemetry.compressorActive: true` and `settings.compressorEnabled: true`. Toggle OFF via `key --key c` and confirm `telemetry.compressorActive: false`.
- **Theater Mode.** Run `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '[data-thp-btn="theater"]'`. State shows `ui.theaterActive: true`. Restore with `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs key --run-id <run-id> --key t --alt` and confirm `ui.theaterActive: false`.
- **Quality lock.** Open the menu with `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '[data-thp-btn="quality"]'`, capture `screenshot --name controls-quality-menu`, then select the second quality option via `node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs click --run-id <run-id> --selector '.thp-menu .thp-menu-item:nth-of-type(2)'`. State confirms `telemetry.qualityLabel` updates to the selected rendition without pausing (`video.paused: false`, `ui.qualityMenuOpen: false`).
- **Settings active state & close.** Open settings via `click --selector '[data-thp-btn="settings"]'`. State shows `ui.settingsOpen: true` and `ui.settingsAriaExpanded: "true"`. Press `Escape` (`key --key Escape`) and verify `ui.settingsOpen: false` and `ui.settingsAriaExpanded: "false"`.
- **Status pill snap & Clip feedback.** Click `.thp-pill` (`click --selector '.thp-pill'`) and confirm `ui.settingsOpen: false` and `ui.toastText` reads `"Синхронизация с эфиром"`. Click `[data-thp-btn="clip"]` and confirm clear feedback toast (logged-out toast in unauthenticated profiles, or clip editor opened when logged in) with no hang.

## Gotchas

- Browser autoplay policy may start `<video>` muted on first load before a user gesture; setting volume or clicking `[data-thp-btn="mute"]` explicitly unmutes and syncs settings.
- Keyboard shortcuts are intentionally ignored when focus is inside a text input or chat composer (`contenteditable`). Click `.thp-click-layer` or ensure focus is outside inputs if needed.
