import { spawnSync } from "node:child_process";

const entry = process.argv[2];
if (!entry) {
  console.error("Usage: node scripts/build-entry.mjs <background|main|content|popup>");
  process.exit(1);
}

const result = spawnSync(
  process.platform === "win32" ? "npx.cmd" : "npx",
  ["vite", "build"],
  {
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, EXT_ENTRY: entry },
  }
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
