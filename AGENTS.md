# Project Agent Rules

## Silent Browser Verification

- Always pass `--mute-audio` when launching Chrome/Chromium for verification, debugging, or reproduction scripts. This silences OS audio output while keeping `<video>.muted === false`, `AudioContext`, and Chromium background-audio behavior intact.
- Prefer the repository verification drivers: `.agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs`, `npm run verify:chrome`, and `npm run verify:bg` (Dedicated Worker MSE / `MediaSourceHandle`, 6s main-thread freeze survival, 18s untouched hidden tab under heavy foreground scroll/GPU load, hidden stall & 403 recovery, and instant HUD return check — all enforce `--mute-audio` by default). For end-to-end browser recipes, read [verify-twitch-hls-player/SKILL.md](.agents/skills/verify-twitch-hls-player/SKILL.md).
