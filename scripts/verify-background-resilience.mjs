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

    // CHECK 1: Verify Dedicated Worker MSE (MediaSourceHandle) + all Worker subsystems are active!
    const workerState = await pageCdp.eval(`(() => {
      const v = document.querySelector('video[data-thp-video="true"]');
      return {
        workerTimerActive: window.__THP_DEBUG__.isWorkerTimerActive(),
        transmuxerWorkerActive: window.__THP_DEBUG__.isTransmuxerWorkerActive(),
        fetchWorkerActive: window.__THP_DEBUG__.isFetchWorkerActive(),
        workerMseActive: window.__THP_DEBUG__.isWorkerMseActive(),
        srcObjectType: v?.srcObject ? Object.prototype.toString.call(v.srcObject) : null,
      };
    })()`);
    console.log(`[check1] ${JSON.stringify(workerState)}`);
    assert(workerState.workerTimerActive === true, "WorkerTimerScheduler is not using a Dedicated Web Worker");
    assert(workerState.transmuxerWorkerActive === true, "hls.js transmuxer is NOT running in a Dedicated Web Worker");
    assert(workerState.fetchWorkerActive === true, "Fetch transport is NOT running in a Dedicated Web Worker");
    assert(workerState.workerMseActive === true, "Worker MSE engine is NOT active!");
    assert(
      workerState.srcObjectType === "[object MediaSourceHandle]",
      `Expected video.srcObject === MediaSourceHandle, got ${workerState.srcObjectType}`
    );

    // CHECK 2a: BRUTAL 6.0-SECOND COMPLETE MAIN-THREAD FREEZE while hidden!
    // Main-thread MSE dies here (~2.5s buffer runs dry -> waiting -> audio stops).
    // Worker MSE (MediaSourceHandle) MUST keep fetching, transmuxing, and appending straight through!
    console.log("[check2a] Hiding tab and freezing main thread synchronously for 6.0s...");
    await browserCdp.send("Target.activateTarget", { targetId: bgTabId });
    await sleep(1000);
    const freezeRes = await pageCdp.eval(`(async () => {
      const v = document.querySelector('video[data-thp-video="true"]');
      let waitingDuringFreeze = 0;
      let emptiedDuringFreeze = 0;
      const onW = () => { waitingDuringFreeze += 1; };
      const onE = () => { emptiedDuringFreeze += 1; };
      v.addEventListener("waiting", onW);
      v.addEventListener("emptied", onE);
      const getBufEnd = () => v.buffered.length ? +v.buffered.end(v.buffered.length - 1).toFixed(2) : 0;
      const before = { ct: +v.currentTime.toFixed(2), bufEnd: getBufEnd(), rs: v.readyState };
      const endAt = performance.now() + 6000;
      while (performance.now() < endAt) {}
      await new Promise((r) => setTimeout(r, 150));
      v.removeEventListener("waiting", onW);
      v.removeEventListener("emptied", onE);
      const after = {
        ct: +v.currentTime.toFixed(2),
        bufEnd: getBufEnd(),
        rs: v.readyState,
        paused: v.paused,
        w: v.videoWidth,
        waitingDuringFreeze,
        emptiedDuringFreeze,
      };
      return { before, after };
    })()`);
    const ctDeltaFreeze = freezeRes.after.ct - freezeRes.before.ct;
    const bufEndDeltaFreeze = freezeRes.after.bufEnd - freezeRes.before.bufEnd;
    console.log(
      `[check2a] 6.0s complete main-thread freeze: ct ${freezeRes.before.ct} -> ${freezeRes.after.ct} (+${ctDeltaFreeze.toFixed(2)}s), bufEnd ${freezeRes.before.bufEnd} -> ${freezeRes.after.bufEnd} (+${bufEndDeltaFreeze.toFixed(2)}s), rs=${freezeRes.after.rs}, waiting=${freezeRes.after.waitingDuringFreeze}, emptied=${freezeRes.after.emptiedDuringFreeze}`
    );
    assert(ctDeltaFreeze >= 5.2, `Playback froze during 6s main-thread freeze (ct advanced only +${ctDeltaFreeze.toFixed(2)}s)`);
    assert(bufEndDeltaFreeze >= 3.5, `Worker MSE did not keep appending segments during 6s main-thread freeze (bufEnd delta +${bufEndDeltaFreeze.toFixed(2)}s)`);
    assert(freezeRes.after.rs >= 3 && !freezeRes.after.paused, `Unhealthy state after 6s freeze: ${JSON.stringify(freezeRes.after)}`);
    assert(freezeRes.after.waitingDuringFreeze === 0, `Audio/video stalled (waiting=${freezeRes.after.waitingDuringFreeze}) during 6s freeze!`);
    assert(freezeRes.after.emptiedDuringFreeze === 0, `Unexpected video.emptied during 6s freeze!`);
    assert(freezeRes.after.w > 0, `videoWidth collapsed to 0 during 6s freeze!`);

    // CHECK 2b: Untouched hidden Twitch tab (NO CDP attached!) while foreground tab simulates heavy X.com scrolling (18s)!
    console.log("[check2b] Detaching CDP from hidden Twitch tab while foreground tab runs heavy scrolling/canvas load (18s)...");
    await pageCdp.eval(`(() => {
      const v = document.querySelector('video[data-thp-video="true"]');
      if (v) v.playbackRate = 1.06;
      window.__EMPTIED_COUNT__ = 0;
      window.__WAITING_COUNT__ = 0;
      v?.addEventListener("emptied", () => { window.__EMPTIED_COUNT__ += 1; });
      v?.addEventListener("waiting", () => { if (document.hidden) window.__WAITING_COUNT__ += 1; });
      window.__UNTOUCHED_START_CT__ = v ? v.currentTime : 0;
    })()`);

    // Close pageCdp completely so DevTools/CDP does NOT wake up the hidden Twitch tab!
    pageCdp.close();
    pageCdp = null;

    // Spin up heavy scrolling + canvas GPU load on the active foreground tab (simulating scrolling X.com)
    const fgTargets = await listTargets(port);
    const fgTarget = fgTargets.find((t) => t.id === bgTabId && t.webSocketDebuggerUrl);
    let fgCdp = null;
    if (fgTarget) {
      fgCdp = new CdpClient(fgTarget.webSocketDebuggerUrl);
      await fgCdp.connect();
      await fgCdp.send("Runtime.enable");
      await fgCdp.eval(`(() => {
        document.body.style.height = "20000px";
        const canvas = document.createElement("canvas");
        canvas.width = 1280; canvas.height = 720;
        canvas.style.position = "fixed"; canvas.style.inset = "0";
        document.body.appendChild(canvas);
        const ctx = canvas.getContext("2d");
        let y = 0;
        window.__FG_LOAD__ = setInterval(() => {
          y = (y + 180) % 15000;
          window.scrollTo(0, y);
          for (let i = 0; i < 60; i++) {
            ctx.fillStyle = "hsl(" + ((y + i * 11) % 360) + ",70%,50%)";
            ctx.fillRect((i * 43) % 1200, (y + i * 29) % 680, 140, 90);
          }
          const busyEnd = performance.now() + 25;
          while (performance.now() < busyEnd) {}
        }, 50);
      })()`);
    }

    await sleep(18_000);

    if (fgCdp) {
      await fgCdp.eval(`clearInterval(window.__FG_LOAD__)`).catch(() => {});
      fgCdp.close();
      fgCdp = null;
    }

    // Re-attach CDP to hidden Twitch tab ONLY AFTER the 18s untouched period
    const targetsAfterFg = await listTargets(port);
    const pageAfterFg = targetsAfterFg.find((t) => t.id === page.id && t.webSocketDebuggerUrl);
    pageCdp = new CdpClient(pageAfterFg.webSocketDebuggerUrl);
    await pageCdp.connect();
    await pageCdp.send("Page.enable");
    await pageCdp.send("Runtime.enable");
    await pageCdp.send("Console.enable");

    const afterCpuBg = await pageCdp.eval(`(() => {
      const v = document.querySelector('video[data-thp-video="true"]');
      const t = window.__THP_DEBUG__.getTelemetry();
      let buf = 0;
      if (v) {
        for (let i = 0; i < v.buffered.length; i++) {
          const s = v.buffered.start(i), e = v.buffered.end(i);
          if (v.currentTime >= s - 0.1 && v.currentTime <= e + 0.1) buf = +(e - v.currentTime).toFixed(2);
        }
      }
      return {
        startCt: window.__UNTOUCHED_START_CT__ || 0,
        ct: v.currentTime,
        paused: v.paused,
        rs: v.readyState,
        rate: v.playbackRate,
        w: v.videoWidth,
        buf,
        emptiedCount: window.__EMPTIED_COUNT__ || 0,
        waitingCount: window.__WAITING_COUNT__ || 0,
      };
    })()`);

    const playedDelta = afterCpuBg.ct - afterCpuBg.startCt;
    console.log(
      `[check2b] 18s untouched hidden under heavy fg scroll/GPU load: played=${playedDelta.toFixed(2)}s, rate=${afterCpuBg.rate}, paused=${afterCpuBg.paused}, rs=${afterCpuBg.rs}, buf=${afterCpuBg.buf}s, waiting=${afterCpuBg.waitingCount}, emptied=${afterCpuBg.emptiedCount}, w=${afterCpuBg.w}`
    );
    assert(afterCpuBg.rate <= 1.01, `playbackRate did not reset to 1.0 while hidden (got ${afterCpuBg.rate})`);
    assert(!afterCpuBg.paused, "Video unexpectedly paused while hidden");
    assert(afterCpuBg.emptiedCount === 0, `Unexpected video.emptied (${afterCpuBg.emptiedCount}) during untouched background playback`);
    assert(afterCpuBg.waitingCount === 0, `Background stall (waiting=${afterCpuBg.waitingCount}) during untouched heavy foreground scroll`);
    assert(afterCpuBg.w > 0, `videoWidth collapsed to 0 during background playback`);
    assert(playedDelta >= 15.5, `Background playback stalled during untouched period (advanced only ${playedDelta.toFixed(2)}s / 18s)`);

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
