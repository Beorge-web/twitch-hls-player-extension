# Project Agent Rules

## Silent Browser Verification

- Always pass `--mute-audio` when launching Chrome/Chromium for verification, debugging, or reproduction scripts. This silences OS audio output while keeping `<video>.muted === false`, `AudioContext`, and Chromium background-audio behavior intact.
- Prefer the repository verification driver (`.agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs`) and `npm run verify:chrome`, which both enforce `--mute-audio` by default. For end-to-end browser recipes, read [verify-twitch-hls-player/SKILL.md](.agents/skills/verify-twitch-hls-player/SKILL.md).
