import { cpSync, mkdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const dist = resolve(root, "dist");

mkdirSync(resolve(dist, "src/popup"), { recursive: true });
mkdirSync(resolve(dist, "icons"), { recursive: true });

cpSync(resolve(root, "public/manifest.json"), resolve(dist, "manifest.json"));
cpSync(resolve(root, "src/popup/popup.html"), resolve(dist, "src/popup/popup.html"));

if (existsSync(resolve(root, "public/icons"))) {
  cpSync(resolve(root, "public/icons"), resolve(dist, "icons"), { recursive: true });
}

console.log("[copy-static] Copied manifest.json, popup.html, and icons to dist/");
