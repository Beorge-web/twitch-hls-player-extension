#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = process.cwd();
const DIST_DIR = resolve(REPO_ROOT, "dist");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  throw new Error("Chrome/Chromium binary not found. Set CHROME_PATH.");
}

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 9222;
      srv.close(() => res(port));
    });
    srv.on("error", rej);
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: ok, reject: fail } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) fail(new Error(`${msg.error.code}: ${msg.error.message}`));
        else ok(msg.result);
      } else if (msg.method && this.handlers.has(msg.method)) {
        for (const fn of this.handlers.get(msg.method)) fn(msg.params);
      }
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((ok, fail) => {
      this.pending.set(id, { resolve: ok, reject: fail });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, userGesture = false) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture,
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
  return (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
}
async function getVersion(port) {
  return (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function main() {
  if (!existsSync(join(DIST_DIR, "manifest.json"))) {
    throw new Error("dist/manifest.json missing. Run npm run build first.");
  }

  const chromePath = resolveChromeBinary();
  const userDataDir = mkdtempSync(join(tmpdir(), "thp-verify-bg-"));
  const port = await getFreePort();
  const proxyUrl = process.env.CHROME_PROXY || "";

  // Real Chrome background throttling & window occlusion ENABLED, OS audio SILENCED!
  const chromeArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--enable-unsafe-extension-debugging",
    ...(proxyUrl ? [`--proxy-server=${proxyUrl}`] : []),
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,800",
    "about:blank",
  ];

  const child = spawn(chromePath, chromeArgs, { stdio: "ignore" });
  const cleanup = () => {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        // ignore
      }
    }
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(1);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(1);
  });

  let pageCdp = null;
  let browserCdp = null;

  try {
    let page = null;
    for (let i = 0; i < 40; i++) {
      try {
        const targets = await listTargets(port);
        page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) break;
      } catch {
        // booting
      }
      await sleep(300);
    }
    assert(Boolean(page), "Chrome CDP did not become ready");

    const ver = await getVersion(port);
    browserCdp = new CdpClient(ver.webSocketDebuggerUrl);
    await browserCdp.connect();
    await browserCdp.send("Extensions.loadUnpacked", { path: DIST_DIR });
    const { targetId: bgTabId } = await browserCdp.send("Target.createTarget", {
      url: "https://example.com",
      background: true,
    });

    pageCdp = new CdpClient(page.webSocketDebuggerUrl);
    await pageCdp.connect();
    await pageCdp.send("Page.enable");
    await pageCdp.send("Runtime.enable");
    await pageCdp.send("Console.enable");

    const exceptions = [];
    pageCdp.on("Runtime.exceptionThrown", (p) => {
      const desc = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "";
      if (desc && !desc.includes("ResizeObserver")) {
        exceptions.push(desc);
        console.log("[EXCEPTION]", desc.slice(0, 220));
      }
    });
    pageCdp.on("Console.messageAdded", (p) => {
      if (p.message.level === "error") {
        console.log("[CONSOLE ERROR]", p.message.text?.slice(0, 220));
      }
    });

    // Discover top live channel
    await pageCdp.send("Page.navigate", { url: "https://www.twitch.tv/directory/all" });
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      try {
        if (await pageCdp.eval("Boolean(window.__THP_DEBUG__)")) break;
      } catch {
        // wait
      }
    }
    const channel = await pageCdp.eval(`
      (async () => {
        const res = await fetch("https://gql.twitch.tv/gql", {
          method: "POST",
          headers: { "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "application/json" },
          body: JSON.stringify({ query: "query { streams(first: 6) { edges { node { broadcaster { login } } } } }" })
        });
        const j = await res.json();
        return j?.data?.streams?.edges?.[0]?.node?.broadcaster?.login || null;
      })()
    `);
    assert(Boolean(channel), "Could not discover a live Twitch channel");
    console.log(`[setup] Testing live channel: ${channel} (silent --mute-audio, real throttling)`);

    await pageCdp.send("Page.navigate", { url: `https://www.twitch.tv/${channel}` });
    let started = false;
    let lastStartState = null;
    for (let i = 0; i < 25; i++) {
      await sleep(1000);
      try {
        const st = await pageCdp.eval(`(() => {
          const t = window.__THP_DEBUG__?.getTelemetry?.();
          const v = document.querySelector('video[data-thp-video="true"]');
          return {
            vis: document.visibilityState,
            workerTimer: window.__THP_DEBUG__?.isWorkerTimerActive?.(),
            status: t?.status,
            lastError: t?.lastError,
            ct: v?.currentTime,
            rs: v?.readyState,
            paused: v?.paused,
            logs: (t?.recentLogs || []).slice(-4).map(l => l.message),
          };
        })()`);
        lastStartState = st;
        if (st.status === "playing" && st.rs >= 3 && st.ct > 0.5) {
          started = true;
          break;
        }
      } catch {
        // wait
      }
    }
    assert(started, `HLS player did not start playing on ${channel}: ${JSON.stringify(lastStartState)}`);

    // Unmute with real user gesture so stream represents audible user playback
    await pageCdp.eval(
      `(() => {
        const unmute = document.querySelector('[data-thp-btn="unmute-banner"].visible');
        if (unmute) unmute.click();
        const v = document.querySelector('video[data-thp-video="true"]');
        if (v) { v.muted = false; v.volume = 0.5; if (v.paused) v.play(); }
      })()`,
      true
    );
    await sleep(1500);

    // CHECK 1: Verify Dedicated Worker timer + HLS transmuxer worker + Fetch worker are ALL active!
    const workerTimerActive = await pageCdp.eval(`window.__THP_DEBUG__.isWorkerTimerActive()`);
    const transmuxerWorkerActive = await pageCdp.eval(
      `window.__THP_DEBUG__.isTransmuxerWorkerActive()`
    );
    const fetchWorkerActive = await pageCdp.eval(`window.__THP_DEBUG__.isFetchWorkerActive()`);
    console.log(
      `[check1] workerTimerActive=${workerTimerActive}, transmuxerWorkerActive=${transmuxerWorkerActive}, fetchWorkerActive=${fetchWorkerActive}`
    );
    assert(workerTimerActive === true, "WorkerTimerScheduler is not using a Dedicated Web Worker");
    assert(
      transmuxerWorkerActive === true,
      "hls.js transmuxer is NOT running in a Dedicated Web Worker (fell back to main thread!)"
    );
    assert(
      fetchWorkerActive === true,
      "ResilientHlsLoader is NOT using the Dedicated Fetch Worker!"
    );

    // CHECK 2: Heavy background main-thread CPU load + DIAG2 2.2s main-thread stall burst while hidden!
    console.log("[check2] Hiding tab under simulated 7TV/Twitch chat CPU load + 2.2s main-thread hiccup (20s)...");
    await pageCdp.eval(`(() => {
      const v = document.querySelector('video[data-thp-video="true"]');
      if (v) v.playbackRate = 1.06; // verify it immediately resets to 1.0 on hide

      // Track unexpected video 'emptied' events and zero-width black-screen states (DIAG2 regression)
      window.__EMPTIED_COUNT__ = 0;
      window.__ZERO_WIDTH_SEEN__ = false;
      v?.addEventListener("emptied", () => { window.__EMPTIED_COUNT__ += 1; });

      // Track telemetry.updatedAt gaps (driven by Worker timer) vs main-thread load
      window.__TELEM_GAPS__ = [];
      let lastTelemTs = window.__THP_DEBUG__.getTelemetry().updatedAt;
      let tickIdx = 0;
      window.__BG_CPU_TIMER__ = setInterval(() => {
        tickIdx += 1;
        const cur = window.__THP_DEBUG__.getTelemetry().updatedAt;
        if (cur !== lastTelemTs) {
          window.__TELEM_GAPS__.push(cur - lastTelemTs);
          lastTelemTs = cur;
        }
        // At +5s hidden (tick 20), inject a 2.2s main-thread hiccup reproducing DIAG2 ms=7019->9675!
        const busyMs = tickIdx === 20 ? 2200 : 35;
        const end = performance.now() + busyMs;
        while (performance.now() < end) {}
      }, 250);
    })()`);

    const beforeHide = await pageCdp.eval(`(() => {
      const v = document.querySelector('video[data-thp-video="true"]');
      const t = window.__THP_DEBUG__.getTelemetry();
      return { ct: v.currentTime, stalls: t.realStalls };
    })()`);

    await browserCdp.send("Target.activateTarget", { targetId: bgTabId });

    let maxRateWhileHidden = 1.0;
    let anyPausedWhileHidden = false;
    for (let i = 1; i <= 10; i++) {
      await sleep(2000);
      const st = await pageCdp.eval(`(() => {
        const v = document.querySelector('video[data-thp-video="true"]');
        const t = window.__THP_DEBUG__.getTelemetry();
        return {
          vis: document.visibilityState,
          ct: Number(v.currentTime.toFixed(2)),
          paused: v.paused,
          rs: v.readyState,
          rate: v.playbackRate,
          buf: t.bufferSec,
          stalls: t.realStalls,
          logs: (t.recentLogs || []).map(l => l.message),
        };
      })()`);
      if (st.rate > maxRateWhileHidden) maxRateWhileHidden = st.rate;
      if (st.paused) anyPausedWhileHidden = true;
      if (i % 2 === 0) {
        console.log(
          `  hidden +${i * 2}s: ct=${st.ct} paused=${st.paused} rs=${st.rs} rate=${st.rate} buf=${st.buf}s stalls=${st.stalls}`
        );
      }
    }

    const afterCpuBg = await pageCdp.eval(`(() => {
      clearInterval(window.__BG_CPU_TIMER__);
      const v = document.querySelector('video[data-thp-video="true"]');
      const t = window.__THP_DEBUG__.getTelemetry();
      const sleepLogs = (t.recentLogs || []).filter(l => l.message.includes("Главный поток спал"));
      return {
        ct: v.currentTime,
        paused: v.paused,
        rs: v.readyState,
        w: v.videoWidth,
        buf: t.bufferSec,
        stalls: t.realStalls,
        emptiedCount: window.__EMPTIED_COUNT__ || 0,
        sleepLogs,
      };
    })()`);

    const playedDelta = afterCpuBg.ct - beforeHide.ct;
    console.log(
      `[check2] 20s hidden under CPU load + 2.2s hiccup: played=${playedDelta.toFixed(2)}s, maxRate=${maxRateWhileHidden}, anyPaused=${anyPausedWhileHidden}, emptied=${afterCpuBg.emptiedCount}, w=${afterCpuBg.w}, sleepLogs=${afterCpuBg.sleepLogs.length}, buf=${afterCpuBg.buf}s`
    );
    assert(maxRateWhileHidden <= 1.01, `playbackRate did not reset to 1.0 while hidden (got ${maxRateWhileHidden})`);
    assert(!anyPausedWhileHidden, "Video unexpectedly paused while hidden");
    assert(afterCpuBg.emptiedCount === 0, `Unexpected video.emptied (${afterCpuBg.emptiedCount}) during background playback (black-screen regression!)`);
    assert(afterCpuBg.w > 0, `videoWidth collapsed to 0 during background playback (black-screen regression!)`);
    assert(playedDelta >= 17, `Background playback stalled under CPU load (advanced only ${playedDelta.toFixed(2)}s / 20s)`);
    assert(afterCpuBg.sleepLogs.length === 0, `Main-thread timer sleep detected: ${JSON.stringify(afterCpuBg.sleepLogs)}`);

    // CHECK 3: Hidden 15s segment stall rescue + hidden 403 playlist expiry recovery (while STILL hidden!)
    console.log("[check3] Injecting 15s segment stall + playlist 403 expiration while hidden...");
    await pageCdp.eval(`(() => {
      const origFetch = window.fetch.bind(window);
      let armStall = true;
      window.__EXPIRE_PLAYLIST_UNTIL__ = 0;
      window.__EXPIRED_PATHS__ = new Set();
      window.__THP_TEST_FETCH__ = async (input, init) => {
        const url = typeof input === "string" ? input : (input instanceof URL ? input.href : input.url);
        const isHedge = init?.cache === "no-store";
        const isPlaylist =
          url.includes("playlist.ttvnw.net") ||
          url.includes("/v1/playlist/") ||
          url.includes(".m3u8");
        const pathKey = (() => {
          try {
            return new URL(url).origin + new URL(url).pathname;
          } catch {
            return url;
          }
        })();
        if (window.__EXPIRED_PATHS__.has(pathKey)) {
          return new Response("Expired", { status: 403, statusText: "Forbidden" });
        }
        if (Date.now() < window.__EXPIRE_PLAYLIST_UNTIL__ && isPlaylist) {
          window.__EXPIRED_PATHS__.add(pathKey);
          return new Response("Expired", { status: 403, statusText: "Forbidden" });
        }
        if (armStall && (/\\.(ts|m4s|mp4|cmf[av])(\\?|$)|\\/v1\\/segment\\//i.test(url)) && !isHedge) {
          armStall = false;
          window.__STALLED_SEG_URL__ = url;
          const realRes = await origFetch(input, init);
          if (!realRes.ok || !realRes.body) return realRes;
          const reader = realRes.body.getReader();
          const stream = new ReadableStream({
            async start(ctrl) {
              try {
                const first = await reader.read();
                if (!first.done && first.value) ctrl.enqueue(first.value);
                await new Promise((res, rej) => {
                  const tm = setTimeout(res, 15000);
                  init?.signal?.addEventListener("abort", () => {
                    clearTimeout(tm);
                    reader.cancel().catch(() => {});
                    rej(new DOMException("Aborted", "AbortError"));
                  }, { once: true });
                });
                ctrl.close();
              } catch (e) { try { ctrl.error(e); } catch {} }
            }
          });
          return new Response(stream, { status: realRes.status, statusText: realRes.statusText, headers: realRes.headers });
        }
        return origFetch(input, init);
      };
    })()`);

    const hedgedBefore = await pageCdp.eval(`window.__THP_DEBUG__.getTelemetry().hedgedWins`);
    let hedgedAfter = hedgedBefore;
    for (let i = 0; i < 10; i++) {
      await sleep(1000);
      hedgedAfter = await pageCdp.eval(`window.__THP_DEBUG__.getTelemetry().hedgedWins`);
      if (hedgedAfter > hedgedBefore) break;
    }
    const check3aDiag = await pageCdp.eval(`(() => {
      const t = window.__THP_DEBUG__.getTelemetry();
      return { stalledUrl: window.__STALLED_SEG_URL__ || null, logs: (t.recentLogs || []).slice(-6).map(l => l.message) };
    })()`);
    console.log(`[check3a] Hidden 15s segment stall hedgedWins: ${hedgedBefore} -> ${hedgedAfter} (stalled=${Boolean(check3aDiag.stalledUrl)})`);
    assert(hedgedAfter > hedgedBefore, `Hidden 15s segment stall was not rescued by hedged retry: ${JSON.stringify(check3aDiag)}`);

    // Now expire the active edge session playlists with 403 while still hidden
    await pageCdp.eval(`window.__EXPIRE_PLAYLIST_UNTIL__ = Date.now() + 4000;`);
    await sleep(10_000);
    const tRec1 = await pageCdp.eval(`(() => {
      const v = document.querySelector('video[data-thp-video="true"]');
      const t = window.__THP_DEBUG__.getTelemetry();
      return { ct: v.currentTime, paused: v.paused, rs: v.readyState, status: t.status, logs: (t.recentLogs || []).map(l => l.message) };
    })()`);
    await sleep(4000);
    const tRec2 = await pageCdp.eval(`(() => {
      const v = document.querySelector('video[data-thp-video="true"]');
      const t = window.__THP_DEBUG__.getTelemetry();
      return { ct: v.currentTime, paused: v.paused, rs: v.readyState, status: t.status };
    })()`);
    console.log(
      `[check3b] Hidden 403 recovery: ct ${tRec1.ct.toFixed(2)} -> ${tRec2.ct.toFixed(2)}, paused=${tRec2.paused}, rs=${tRec2.rs}, status=${tRec2.status}`
    );
    assert(!tRec2.paused && tRec2.rs >= 3, `Hidden 403 recovery failed: ${JSON.stringify(tRec2)}`);
    assert(tRec2.ct - tRec1.ct >= 3.0, `Playback did not keep advancing in background after 403 recovery`);
    assert(
      tRec1.logs.some((m) => m.includes("Восстановление потока в фоне")),
      `Expected background recovery log entry, got: ${JSON.stringify(tRec1.logs)}`
    );

    // CHECK 4: Return to tab -> instant video, instant HUD response on mousemove, ZERO reload!
    console.log("[check4] Returning to Twitch tab and verifying instant video + HUD response...");
    await browserCdp.send("Target.activateTarget", { targetId: page.id });
    await sleep(200);
    const returnCheck1 = await pageCdp.eval(`(() => {
      const container = document.querySelector('.video-player__container');
      container?.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 400, clientY: 300 }));
      const root = document.querySelector('[data-thp-root="true"]');
      const v = document.querySelector('video[data-thp-video="true"]');
      const t = window.__THP_DEBUG__.getTelemetry();
      const q = v?.getVideoPlaybackQuality?.();
      return {
        vis: document.visibilityState,
        hudVisible: root ? !root.classList.contains('thp-idle') : false,
        paused: v?.paused,
        rs: v?.readyState,
        ct: v?.currentTime,
        frames: q?.totalVideoFrames ?? 0,
        status: t?.status,
      };
    })()`);
    await sleep(2000);
    const returnCheck2 = await pageCdp.eval(`(() => {
      const v = document.querySelector('video[data-thp-video="true"]');
      const q = v?.getVideoPlaybackQuality?.();
      return { ct: v?.currentTime, frames: q?.totalVideoFrames ?? 0, rs: v?.readyState, paused: v?.paused };
    })()`);
    const frameDelta = returnCheck2.frames - returnCheck1.frames;
    console.log(
      `[check4] Return to tab: hudVisible=${returnCheck1.hudVisible}, rs=${returnCheck1.rs}, status=${returnCheck1.status}, frames +${frameDelta} in 2s`
    );
    assert(returnCheck1.hudVisible === true, "HUD did not respond immediately to mousemove on tab return");
    assert(returnCheck1.status === "playing" && !returnCheck1.paused && returnCheck1.rs >= 3, `Return state unhealthy: ${JSON.stringify(returnCheck1)}`);
    assert(frameDelta >= 50, `Video frames did not advance smoothly after tab return (+${frameDelta} in 2s)`);
    assert(exceptions.length === 0, `Uncaught page exceptions: ${JSON.stringify(exceptions)}`);

    console.log("\n✅ ALL BACKGROUND RESILIENCE CHECKS PASSED!");
  } finally {
    pageCdp?.close();
    browserCdp?.close();
    cleanup();
  }
}

main().catch((err) => {
  console.error("FAIL:", err instanceof Error ? err.message : err);
  process.exit(1);
});
