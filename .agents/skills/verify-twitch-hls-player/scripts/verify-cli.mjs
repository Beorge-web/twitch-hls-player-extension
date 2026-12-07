#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = process.cwd();
const DIST_DIR = resolve(REPO_ROOT, "dist");
const ARTIFACTS_BASE = resolve(REPO_ROOT, ".verify-artifacts");

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command, flags, positional };
}

function sessionPath(runId) {
  return join(tmpdir(), `thp-verify-session-${runId}.json`);
}

function loadSession(runId) {
  const p = sessionPath(runId);
  if (!existsSync(p)) {
    throw new Error(`Session not found for run-id "${runId}" (${p}). Run "start" first.`);
  }
  return JSON.parse(readFileSync(p, "utf8"));
}

function saveSession(session) {
  writeFileSync(sessionPath(session.runId), JSON.stringify(session, null, 2));
}

function resolveChromeBinary(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);

  if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
      "C:\\Program Files\\Chromium\\Application\\chrome.exe"
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
  } else {
    for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
      const which = spawnSync("which", [bin], { encoding: "utf8" });
      if (which.status === 0 && which.stdout.trim()) {
        candidates.push(which.stdout.trim());
      }
    }
  }

  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  throw new Error(
    "Chrome/Chromium binary not found. Set CHROME_PATH or pass --chrome <path>."
  );
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 9222;
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener("open", () => res(), { once: true });
      this.ws.addEventListener("error", (e) => rej(e), { once: true });
    });
    const rejectAllPending = (reason) => {
      const err = new Error(reason);
      for (const { reject: fail } of this.pending.values()) {
        fail(err);
      }
      this.pending.clear();
    };
    this.ws.addEventListener("close", () => rejectAllPending("CDP WebSocket closed"));
    this.ws.addEventListener("error", () => rejectAllPending("CDP WebSocket error"));
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: ok, reject: fail } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) fail(new Error(`${msg.error.code}: ${msg.error.message}`));
        else ok(msg.result);
      }
    });
  }
  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP WebSocket is not open (state=${this.ws?.readyState})`));
    }
    const id = this.nextId++;
    return new Promise((ok, fail) => {
      this.pending.set(id, { resolve: ok, reject: fail });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        fail(err);
      }
    });
  }
  async eval(expression, awaitPromise = true) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Page exception: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ""}`
      );
    }
    return res.result?.value;
  }
  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function listTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new Error(`CDP /json/list returned HTTP ${res.status}`);
  return res.json();
}

async function getVersionInfo(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!res.ok) throw new Error(`CDP /json/version returned HTTP ${res.status}`);
  return res.json();
}

async function waitForCdp(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await listTargets(port);
      const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return { page, targets };
    } catch {
      // still starting
    }
    await sleep(300);
  }
  throw new Error(`Chrome CDP port ${port} did not become ready within ${timeoutMs}ms`);
}

async function withPageCdp(session, targetId, fn) {
  const targets = await listTargets(session.port);
  const tid = targetId || session.mainTargetId;
  const target = targets.find((t) => t.id === tid && t.webSocketDebuggerUrl);
  if (!target) {
    throw new Error(`Target ${tid} not found in Chrome CDP targets`);
  }
  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();
  try {
    await cdp.send("Runtime.enable");
    return await fn(cdp, target);
  } finally {
    cdp.close();
  }
}

async function withBrowserCdp(session, fn) {
  const ver = await getVersionInfo(session.port);
  const cdp = new CdpClient(ver.webSocketDebuggerUrl);
  await cdp.connect();
  try {
    return await fn(cdp);
  } finally {
    cdp.close();
  }
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPidTree(pid) {
  if (!isPidAlive(pid)) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
}

function readBuiltManifest() {
  const manifestPath = join(DIST_DIR, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Built extension missing at ${manifestPath}. Run "npm run build" first.`);
  }
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

function computeDistFingerprint() {
  const hash = createHash("sha256");
  const files = [
    "manifest.json",
    "assets/main.js",
    "assets/content.js",
    "assets/background.js",
    "assets/popup.js",
    "assets/popup.css",
    "src/popup/popup.html",
  ];
  for (const rel of files) {
    const abs = join(DIST_DIR, rel);
    hash.update(rel);
    if (existsSync(abs)) {
      hash.update(readFileSync(abs));
    }
  }
  return hash.digest("hex").slice(0, 16);
}

function parseRunId(flags, allowDefault = false) {
  if (flags["run-id"] === undefined) {
    if (allowDefault) return `run-${Date.now()}`;
    throw new Error("--run-id is required");
  }
  if (typeof flags["run-id"] !== "string" || !flags["run-id"].trim()) {
    throw new Error("--run-id must be a non-empty string value");
  }
  return flags["run-id"].trim();
}

function requireSession(flags) {
  const runId = parseRunId(flags, false);
  const session = loadSession(runId);
  const targetId = flags["target-id"] ? String(flags["target-id"]) : session.mainTargetId;
  return { session, targetId };
}

async function readPageState(cdp) {
  return cdp.eval(`
    (() => {
      const dbg = window.__THP_DEBUG__;
      const t = dbg?.getTelemetry?.() ?? null;
      const route = dbg?.getRoute?.() ?? null;
      const settings = dbg?.getSettings?.() ?? null;
      const v = document.querySelector('video[data-thp-video="true"]');
      const nativeVideos = [...document.querySelectorAll('video:not([data-thp-video])')];
      const ranges = [];
      if (v) {
        for (let i = 0; i < v.buffered.length; i++) {
          ranges.push([Number(v.buffered.start(i).toFixed(2)), Number(v.buffered.end(i).toFixed(2))]);
        }
      }
      const q = v?.getVideoPlaybackQuality?.();
      const buttons = [...document.querySelectorAll('[data-thp-btn]')].map(b => b.getAttribute('data-thp-btn'));
      const pillText = document.querySelector('.thp-pill')?.textContent?.trim() ?? null;
      const qualityText = document.querySelector('[data-thp-btn="quality"]')?.textContent?.trim() ?? null;
      const liveBadgeText = document.querySelector('[data-thp-btn="live-badge"]')?.textContent?.trim() ?? null;
      return {
        url: location.href,
        visibilityState: document.visibilityState,
        hasDebugHandle: Boolean(dbg),
        route,
        settings: settings ? {
          enabled: settings.enabled,
          targetLatencySec: settings.targetLatencySec,
          qualityPreference: settings.qualityPreference,
          volume: settings.volume,
          muted: settings.muted,
          compressorEnabled: settings.compressor?.enabled ?? false,
        } : null,
        telemetry: t ? {
          status: t.status,
          channel: t.channel,
          active: t.active,
          node: t.node,
          broadcasterLatencySec: t.broadcasterLatencySec,
          liveEdgeLatencySec: t.liveEdgeLatencySec,
          bufferSec: t.bufferSec,
          qualityLabel: t.qualityLabel,
          hedgedWins: t.hedgedWins,
          stallTriggers: t.stallTriggers,
          nodeSwitches: t.nodeSwitches,
          realStalls: t.realStalls,
          compressorActive: t.compressorActive,
          dvrAvailable: t.dvrAvailable,
          dvrActive: t.dvrActive,
          dvrDurationSec: t.dvrDurationSec,
          dvrPositionSec: t.dvrPositionSec,
          lastError: t.lastError,
          recentLogs: (t.recentLogs ?? []).slice(-10),
        } : null,
        video: v ? {
          connected: v.isConnected,
          currentTime: Number(v.currentTime.toFixed(2)),
          readyState: v.readyState,
          networkState: v.networkState,
          paused: v.paused,
          muted: v.muted,
          volume: Number(v.volume.toFixed(2)),
          playbackRate: v.playbackRate,
          resolution: v.videoWidth + "x" + v.videoHeight,
          errorCode: v.error?.code ?? null,
          totalVideoFrames: q?.totalVideoFrames ?? null,
          droppedVideoFrames: q?.droppedVideoFrames ?? null,
          bufferedRanges: ranges,
        } : null,
        nativeVideos: nativeVideos.map(nv => ({
          paused: nv.paused,
          muted: nv.muted,
          visibleRects: nv.getClientRects().length,
        })),
        ui: {
          hasRoot: Boolean(document.querySelector('[data-thp-root="true"]')),
          hasReenablePill: Boolean(document.querySelector('.thp-reenable-pill')),
          hasSeekbar: Boolean(document.querySelector('[data-thp-seekbar="true"]')),
          seekbarAvailable: Boolean(document.querySelector('.thp-timeline-section.available')),
          theaterActive: dbg?.isTheaterActive?.() ?? null,
          settingsOpen: Boolean(document.querySelector('[data-thp-btn="settings"].thp-btn-open')),
          settingsAriaExpanded: document.querySelector('[data-thp-btn="settings"]')?.getAttribute('aria-expanded') ?? null,
          qualityMenuOpen: Boolean(document.querySelector('[data-thp-btn="quality"].thp-btn-open')),
          unmuteBannerVisible: Boolean(document.querySelector('[data-thp-btn="unmute-banner"].visible')),
          toastText: document.querySelector('.thp-toast.visible')?.textContent?.trim() ?? null,
          pillText,
          qualityText,
          liveBadgeText,
          buttons,
        },
      };
    })()
  `);
}

async function cmdStart(flags) {
  const runId = parseRunId(flags, true);
  const existingPath = sessionPath(runId);
  if (existsSync(existingPath)) {
    try {
      const prev = JSON.parse(readFileSync(existingPath, "utf8"));
      if (isPidAlive(prev.pid)) {
        throw new Error(
          `Session "${runId}" is already running (PID ${prev.pid}). Run "cleanup --run-id ${runId}" first or choose a different --run-id.`
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("is already running")) {
        throw err;
      }
    }
  }
  if (flags.build || !existsSync(join(DIST_DIR, "manifest.json"))) {
    const build = spawnSync("npm", ["run", "build"], {
      cwd: REPO_ROOT,
      shell: true,
      encoding: "utf8",
    });
    if (build.status !== 0) {
      throw new Error(`Build failed:\n${build.stdout}\n${build.stderr}`);
    }
  }

  const manifest = readBuiltManifest();
  const distHash = computeDistFingerprint();
  const chromePath = resolveChromeBinary(flags.chrome);
  const proxyUrl = typeof flags.proxy === "string" ? flags.proxy : (process.env.CHROME_PROXY || "");
  const userDataDir = mkdtempSync(join(tmpdir(), `thp-verify-profile-${runId}-`));
  const artifactDir = join(ARTIFACTS_BASE, runId);
  mkdirSync(artifactDir, { recursive: true });

  const port = await getFreePort();
  const chromeArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--enable-unsafe-extension-debugging",
    ...(proxyUrl ? [`--proxy-server=${proxyUrl}`] : []),
    "--autoplay-policy=no-user-gesture-required",
    "--no-first-run",
    "--no-default-browser-check",
    "--mute-audio",
    "--disable-backgrounding-occluded-windows",
    ...(flags["disable-throttling"]
      ? ["--disable-background-timer-throttling", "--disable-renderer-backgrounding"]
      : []),
    "--window-size=1280,800",
    ...(flags.visible ? [] : ["--window-position=-2400,-2400"]),
    "about:blank",
  ];

  const child = spawn(chromePath, chromeArgs, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  try {
    const { page } = await waitForCdp(port, 15000);
    const ver = await getVersionInfo(port);
    const browserCdp = new CdpClient(ver.webSocketDebuggerUrl);
    await browserCdp.connect();
    let extId = null;
    let bgTabId = null;
    try {
      const loadRes = await browserCdp.send("Extensions.loadUnpacked", { path: DIST_DIR });
      extId = loadRes.id;
      const bgRes = await browserCdp.send("Target.createTarget", {
        url: "about:blank",
        background: true,
      });
      bgTabId = bgRes.targetId;
    } finally {
      browserCdp.close();
    }

    await sleep(600);
    // Navigate main tab to twitch.tv/directory/all and verify MAIN world script actually loads
    const pageCdp = new CdpClient(page.webSocketDebuggerUrl);
    await pageCdp.connect();
    try {
      await pageCdp.send("Page.enable");
      await pageCdp.send("Runtime.enable");
      await pageCdp.send("Page.navigate", { url: "https://www.twitch.tv/directory/all" });
      let loaded = false;
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        try {
          loaded = await pageCdp.eval(`Boolean(window.__THP_DEBUG__)`);
        } catch {
          continue;
        }
        if (loaded) break;
      }
      if (!loaded) {
        throw new Error("Extension MAIN world handle __THP_DEBUG__ did not initialize on twitch.tv");
      }
    } finally {
      pageCdp.close();
    }

    const session = {
      runId,
      pid: child.pid,
      port,
      extensionId: extId,
      manifestVersion: manifest.version,
      distHash,
      mainTargetId: page.id,
      bgTabId,
      userDataDir,
      artifactDir,
      throttlingEnabled: !flags["disable-throttling"],
      startedAt: new Date().toISOString(),
    };
    saveSession(session);
    console.log(JSON.stringify({ ok: true, ...session }, null, 2));
  } catch (err) {
    killPidTree(child.pid);
    await sleep(600);
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

async function cmdDoctor(flags) {
  const { session } = requireSession(flags);
  const builtManifest = readBuiltManifest();
  const currentDistHash = computeDistFingerprint();
  const pidAlive = isPidAlive(session.pid);
  if (!pidAlive) {
    throw new Error(`Doctor failed: Chrome PID ${session.pid} is not running`);
  }
  const targets = await listTargets(session.port);
  const mainTarget = targets.find((t) => t.id === session.mainTargetId);
  if (!mainTarget) {
    throw new Error(`Doctor failed: main target ${session.mainTargetId} missing on port ${session.port}`);
  }
  const hasDebugHandle = await withPageCdp(session, session.mainTargetId, (cdp) =>
    cdp.eval(`Boolean(window.__THP_DEBUG__)`)
  );
  const versionMatch = builtManifest.version === session.manifestVersion;
  const buildMatch = !session.distHash || currentDistHash === session.distHash;
  const isTwitchUrl = String(mainTarget.url || "").includes("twitch.tv");
  const debugOk = !isTwitchUrl || hasDebugHandle;
  const result = {
    ok: pidAlive && Boolean(mainTarget) && versionMatch && buildMatch && debugOk,
    runId: session.runId,
    pid: session.pid,
    pidAlive,
    port: session.port,
    extensionId: session.extensionId,
    loadedVersion: session.manifestVersion,
    distVersion: builtManifest.version,
    versionMatch,
    loadedDistHash: session.distHash ?? null,
    currentDistHash,
    buildMatch,
    currentUrl: mainTarget.url,
    hasDebugHandle,
    artifactDir: session.artifactDir,
    throttlingEnabled: session.throttlingEnabled,
  };
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

async function cmdDiscover(flags) {
  const session = loadSession(String(flags["run-id"]));
  const count = Number(flags.count || 6);
  const channels = await withPageCdp(session, session.mainTargetId, (cdp) =>
    cdp.eval(`
      (async () => {
        const res = await fetch("https://gql.twitch.tv/gql", {
          method: "POST",
          headers: {
            "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            query: \`query { streams(first: ${count}) { edges { node { broadcaster { login } viewersCount archiveVideo { id lengthSeconds } } } } }\`
          })
        });
        const j = await res.json();
        return (j?.data?.streams?.edges || []).map(e => ({
          login: e?.node?.broadcaster?.login,
          viewers: e?.node?.viewersCount ?? 0,
          hasDvr: Boolean(e?.node?.archiveVideo?.id),
          dvrLengthSec: e?.node?.archiveVideo?.lengthSeconds ?? 0,
        })).filter(x => x.login);
      })()
    `)
  );
  console.log(JSON.stringify(channels, null, 2));
}

async function cmdGoto(flags) {
  const { session, targetId } = requireSession(flags);
  const url = String(flags.url || "");
  if (!url) throw new Error("--url is required");
  const timeoutSec = Number(flags.timeout || 25);

  const finalState = await withPageCdp(session, targetId, async (cdp) => {
    await cdp.send("Page.enable");
    await cdp.send("Page.navigate", { url });
    if (flags["wait-playing"]) {
      for (let i = 0; i < timeoutSec; i++) {
        await sleep(1000);
        let st;
        try {
          st = await readPageState(cdp);
        } catch {
          continue;
        }
        if (
          st.telemetry?.status === "playing" &&
          st.video &&
          st.video.readyState >= 3 &&
          st.video.currentTime > 0.5
        ) {
          return st;
        }
      }
      const st = await readPageState(cdp);
      throw new Error(`Timed out waiting for playback on ${url}: ${JSON.stringify(st.telemetry)}`);
    }
    await sleep(1500);
    return readPageState(cdp);
  });
  console.log(JSON.stringify(finalState, null, 2));
}

async function cmdSpaGoto(flags) {
  const { session, targetId } = requireSession(flags);
  const path = String(flags.path || "");
  if (!path.startsWith("/")) throw new Error("--path must start with '/' (e.g. /channel or /directory)");
  const timeoutSec = Number(flags.timeout || 25);

  const finalState = await withPageCdp(session, targetId, async (cdp) => {
    await cdp.eval(`
      (() => {
        const targetPath = ${JSON.stringify(path)};
        const link = [...document.querySelectorAll("a[href]")].find(
          (a) => a.getAttribute("href") === targetPath
        );
        if (link) {
          link.click();
        } else {
          window.history.pushState({}, "", targetPath);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }
      })()
    `);
    if (flags["wait-playing"]) {
      const expectedChannel = path.split(/[?#]/)[0].replace(/^\/+/, "").split("/")[0].toLowerCase();
      for (let i = 0; i < timeoutSec; i++) {
        await sleep(1000);
        let st;
        try {
          st = await readPageState(cdp);
        } catch {
          continue;
        }
        if (
          st.telemetry?.channel === expectedChannel &&
          st.telemetry?.status === "playing" &&
          st.video &&
          st.video.readyState >= 3 &&
          st.video.currentTime > 0.5
        ) {
          return st;
        }
      }
      const st = await readPageState(cdp);
      throw new Error(`Timed out waiting for SPA playback on ${path}: ${JSON.stringify(st.telemetry)}`);
    }
    await sleep(1500);
    return readPageState(cdp);
  });
  console.log(JSON.stringify(finalState, null, 2));
}

async function cmdState(flags) {
  const { session, targetId } = requireSession(flags);
  const st = await withPageCdp(session, targetId, (cdp) => readPageState(cdp));
  console.log(JSON.stringify(st, null, 2));
}

async function cmdClick(flags) {
  const session = loadSession(String(flags["run-id"]));
  const selector = String(flags.selector || "");
  if (!selector) throw new Error("--selector is required");
  const targetId = flags["target-id"] ? String(flags["target-id"]) : session.mainTargetId;
  const res = await withPageCdp(session, targetId, async (cdp) => {
    const clicked = await cdp.eval(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, reason: "element not found" };
        el.click();
        return { ok: true, tag: el.tagName, text: el.textContent?.trim()?.slice(0, 60) ?? "" };
      })()
    `);
    await sleep(Number(flags["wait-ms"] || 400));
    return clicked;
  });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
}

async function cmdSetRange(flags) {
  const session = loadSession(String(flags["run-id"]));
  const selector = String(flags.selector || "");
  const value = String(flags.value ?? "");
  if (!selector || value === "") throw new Error("--selector and --value are required");
  const targetId = flags["target-id"] ? String(flags["target-id"]) : session.mainTargetId;
  const res = await withPageCdp(session, targetId, async (cdp) => {
    const out = await cdp.eval(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.tagName !== "INPUT") return { ok: false, reason: "range input not found" };
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, value: el.value };
      })()
    `);
    await sleep(300);
    return out;
  });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
}

async function cmdKey(flags) {
  const session = loadSession(String(flags["run-id"]));
  const key = String(flags.key || "");
  if (!key) throw new Error("--key is required");
  const alt = Boolean(flags.alt);
  const targetId = flags["target-id"] ? String(flags["target-id"]) : session.mainTargetId;
  await withPageCdp(session, targetId, async (cdp) => {
    const modifiers = alt ? 1 : 0;
    const code =
      key === " " || key === "Space"
        ? "Space"
        : key.length === 1
          ? `Key${key.toUpperCase()}`
          : key;
    const realKey = key === "Space" ? " " : key;
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: realKey,
      code,
      modifiers,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: realKey,
      code,
      modifiers,
    });
    await sleep(400);
  });
  console.log(JSON.stringify({ ok: true, key, alt }));
}

async function cmdTabHide(flags) {
  const session = loadSession(String(flags["run-id"]));
  await withBrowserCdp(session, async (cdp) => {
    await cdp.send("Target.activateTarget", { targetId: session.bgTabId });
  });
  await sleep(300);
  if (flags.freeze) {
    await withPageCdp(session, session.mainTargetId, async (cdp) => {
      await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
    });
  }
  console.log(JSON.stringify({ ok: true, hidden: true, frozen: Boolean(flags.freeze) }));
}

async function cmdTabShow(flags) {
  const session = loadSession(String(flags["run-id"]));
  if (flags.unfreeze) {
    await withPageCdp(session, session.mainTargetId, async (cdp) => {
      await cdp.send("Page.setWebLifecycleState", { state: "active" });
    });
  }
  await withBrowserCdp(session, async (cdp) => {
    await cdp.send("Target.activateTarget", { targetId: session.mainTargetId });
  });
  await sleep(300);
  console.log(JSON.stringify({ ok: true, hidden: false, unfrozen: Boolean(flags.unfreeze) }));
}

async function cmdOpenBg(flags) {
  const session = loadSession(String(flags["run-id"]));
  const url = String(flags.url || "");
  if (!url) throw new Error("--url is required");
  const { targetId } = await withBrowserCdp(session, (cdp) =>
    cdp.send("Target.createTarget", { url, background: true })
  );
  console.log(JSON.stringify({ ok: true, targetId, url }));
}

async function cmdActivateTab(flags) {
  const session = loadSession(String(flags["run-id"]));
  const targetId = String(flags["target-id"] || session.mainTargetId);
  await withBrowserCdp(session, (cdp) =>
    cdp.send("Target.activateTarget", { targetId })
  );
  await sleep(300);
  console.log(JSON.stringify({ ok: true, targetId }));
}

async function cmdOpenPopup(flags) {
  const { session } = requireSession(flags);
  const popupUrl = `chrome-extension://${session.extensionId}/src/popup/popup.html`;
  // Ensure the Twitch main tab is active in currentWindow and open popup.html in a
  // background tab so chrome.tabs.query({ active: true, currentWindow: true }) resolves
  // to the real Twitch tab and exercises popup.ts's live telemetry path unchanged.
  await withBrowserCdp(session, (cdp) =>
    cdp.send("Target.activateTarget", { targetId: session.mainTargetId })
  );
  const { targetId } = await withBrowserCdp(session, (cdp) =>
    cdp.send("Target.createTarget", { url: popupUrl, background: true })
  );
  await sleep(1200);
  let info;
  try {
    info = await withPageCdp(session, targetId, async (cdp) => {
      let dom = null;
      for (let i = 0; i < 6; i++) {
        dom = await cdp.eval(`
          (() => ({
            title: document.title,
            subtitle: document.getElementById("channelSubtitle")?.textContent?.trim() ?? null,
            node: document.getElementById("mNode")?.textContent?.trim() ?? null,
            latency: document.getElementById("mLatency")?.textContent?.trim() ?? null,
            buffer: document.getElementById("mBuffer")?.textContent?.trim() ?? null,
            quality: document.getElementById("mQuality")?.textContent?.trim() ?? null,
            hedged: document.getElementById("mHedged")?.textContent?.trim() ?? null,
            switchesStalls: document.getElementById("mSwitchesStalls")?.textContent?.trim() ?? null,
            latencySetting: document.getElementById("latencyVal")?.textContent?.trim() ?? null,
            enabledChecked: document.getElementById("enabledToggle")?.checked ?? null,
          }))()
        `);
        if (dom.node && dom.node !== "—") break;
        await sleep(300);
      }
      if (flags.screenshot) {
        // Freeze popup JS before activating the tab so popup.ts's 1s pollActiveTab interval
        // cannot overwrite the rendered live telemetry with empty state on tab switch.
        await cdp.send("Emulation.setScriptExecutionDisabled", { value: true });
        await withBrowserCdp(session, (bcdp) =>
          bcdp.send("Target.activateTarget", { targetId })
        );
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        const outPath = join(session.artifactDir, `${flags.screenshot}.png`);
        writeFileSync(outPath, Buffer.from(shot.data, "base64"));
        dom.screenshotPath = outPath;
      }
      return dom;
    });
  } finally {
    await withBrowserCdp(session, async (cdp) => {
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
      await cdp.send("Target.activateTarget", { targetId: session.mainTargetId }).catch(() => {});
    });
  }
  console.log(JSON.stringify({ ok: true, popupUrl, ...info }, null, 2));
}

async function cmdScreenshot(flags) {
  const session = loadSession(String(flags["run-id"]));
  const name = String(flags.name || `shot-${Date.now()}`);
  const targetId = flags["target-id"] ? String(flags["target-id"]) : session.mainTargetId;
  const outPath = join(session.artifactDir, `${name}.png`);
  await withPageCdp(session, targetId, async (cdp) => {
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(outPath, Buffer.from(shot.data, "base64"));
  });
  console.log(JSON.stringify({ ok: true, path: outPath }));
}

async function cmdSaveState(flags) {
  const session = loadSession(String(flags["run-id"]));
  const name = String(flags.name || `state-${Date.now()}`);
  const targetId = flags["target-id"] ? String(flags["target-id"]) : session.mainTargetId;
  const outPath = join(session.artifactDir, `${name}.json`);
  const st = await withPageCdp(session, targetId, (cdp) => readPageState(cdp));
  writeFileSync(outPath, JSON.stringify(st, null, 2));
  console.log(JSON.stringify({ ok: true, path: outPath }));
}

async function cmdCleanup(flags) {
  const runId = parseRunId(flags, false);
  const p = sessionPath(runId);
  if (!existsSync(p)) {
    console.log(JSON.stringify({ ok: true, message: "Session already cleaned up", runId }));
    return;
  }
  const session = JSON.parse(readFileSync(p, "utf8"));
  killPidTree(session.pid);
  await sleep(600);
  try {
    rmSync(session.userDataDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  try {
    rmSync(p, { force: true });
  } catch {
    // ignore
  }
  // Never delete session.artifactDir — proof artifacts must survive cleanup!
  console.log(
    JSON.stringify(
      {
        ok: true,
        runId,
        killedPid: session.pid,
        pidAliveAfter: isPidAlive(session.pid),
        artifactsPreservedAt: session.artifactDir,
      },
      null,
      2
    )
  );
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  switch (command) {
    case "start":
      return cmdStart(flags);
    case "doctor":
      return cmdDoctor(flags);
    case "discover":
      return cmdDiscover(flags);
    case "goto":
      return cmdGoto(flags);
    case "spa-goto":
      return cmdSpaGoto(flags);
    case "state":
      return cmdState(flags);
    case "click":
      return cmdClick(flags);
    case "set-range":
      return cmdSetRange(flags);
    case "key":
      return cmdKey(flags);
    case "tab-hide":
      return cmdTabHide(flags);
    case "tab-show":
      return cmdTabShow(flags);
    case "open-bg":
      return cmdOpenBg(flags);
    case "activate-tab":
      return cmdActivateTab(flags);
    case "open-popup":
      return cmdOpenPopup(flags);
    case "screenshot":
      return cmdScreenshot(flags);
    case "save-state":
      return cmdSaveState(flags);
    case "cleanup":
      return cmdCleanup(flags);
    default:
      console.error(
        "Usage: node .agents/skills/verify-twitch-hls-player/scripts/verify-cli.mjs <start|doctor|discover|goto|spa-goto|state|click|set-range|key|tab-hide|tab-show|open-bg|activate-tab|open-popup|screenshot|save-state|cleanup> [--run-id <id> ...]"
      );
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
