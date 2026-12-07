import { defineConfig, type Plugin } from "vite";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const entry = process.argv.includes("--mode") ? process.env.EXT_ENTRY || "background" : process.env.EXT_ENTRY || "background";

const entryMap: Record<string, string> = {
  background: resolve(__dirname, "src/background/index.ts"),
  worker: resolve(__dirname, "src/worker/hls-mse-worker.ts"),
  main: resolve(__dirname, "src/main-world/index.ts"),
  content: resolve(__dirname, "src/content/index.ts"),
  popup: resolve(__dirname, "src/popup/popup.ts"),
};

if (!entryMap[entry]) {
  throw new Error(`Unknown EXT_ENTRY: ${entry}`);
}

function workerMseBundleVirtualPlugin(): Plugin {
  const virtualId = "virtual:thp-hls-mse-worker";
  const resolvedId = "\0" + virtualId;
  return {
    name: "thp-worker-mse-virtual",
    resolveId(id) {
      if (id === virtualId) return resolvedId;
      return null;
    },
    load(id) {
      if (id !== resolvedId) return null;
      const bundlePath = resolve(__dirname, "dist/assets/worker.js");
      if (!existsSync(bundlePath)) {
        return "export default '';";
      }
      const code = readFileSync(bundlePath, "utf8");
      return `export default ${JSON.stringify(code)};`;
    },
  };
}

export default defineConfig({
  plugins: [workerMseBundleVirtualPlugin()],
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
