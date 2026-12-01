import { defineConfig } from "vite";
import { resolve } from "node:path";

const entry = process.env.EXT_ENTRY || "background";

const entryMap: Record<string, string> = {
  background: resolve(__dirname, "src/background/index.ts"),
  main: resolve(__dirname, "src/main-world/index.ts"),
  content: resolve(__dirname, "src/content/index.ts"),
  popup: resolve(__dirname, "src/popup/popup.ts"),
};

if (!entryMap[entry]) {
  throw new Error(`Unknown EXT_ENTRY: ${entry}`);
}

export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: entry === "background",
    sourcemap: false,
    minify: "esbuild",
    target: "es2022",
    cssCodeSplit: false,
    lib: {
      entry: entryMap[entry],
      name: `TwitchHlsPlayer_${entry}`,
      formats: ["iife"],
      fileName: () => `assets/${entry}.js`,
    },
    rollupOptions: {
      output: {
        assetFileNames: (assetInfo) => {
          if (assetInfo.name?.endsWith(".css")) {
            return `assets/${entry}.css`;
          }
          return "assets/[name][extname]";
        },
      },
    },
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
});
