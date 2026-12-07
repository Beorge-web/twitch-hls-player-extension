import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import net from "node:net";

const CHROME_PATH =
  process.env.CHROME_PATH ||
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const DIST_PATH = resolve(process.cwd(), "dist");
const PROXY_URL = process.env.CHROME_PROXY || "";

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      this.ws.addEventListener("open", () => resolveOpen(), { once: true });
      this.ws.addEventListener("error", (e) => rejectOpen(e), { once: true });
    });

    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = this.eventHandlers.get(msg.method);
        if (list) {
          for (const fn of list) fn(msg.params);
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) {
      this.eventHandlers.set(method, new Set());
    }
    this.eventHandlers.get(method).add(fn);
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

async function waitForCdpEndpoint(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return { page, targets };
      }
    } catch {
      // still starting
    }
    await sleep(300);
  }
  throw new Error("Chrome CDP endpoint did not become ready in time");
}

async function main() {
  const userDataDir = mkdtempSync(resolve(tmpdir(), "thp-chrome-test-"));
  const port = await getFreePort();
  console.log(`[setup] Launching Chrome with extension from ${DIST_PATH}`);
  console.log(`[setup] CDP port=${port}, proxy=${PROXY_URL || "direct"}`);

  const chromeArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--enable-unsafe-extension-debugging",
    ...(PROXY_URL ? [`--proxy-server=${PROXY_URL}`] : []),
    "--autoplay-policy=no-user-gesture-required",
    "--no-first-run",
    "--no-default-browser-check",
    "--mute-audio",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--window-size=1280,800",
    "--window-position=-2400,-2400",
    "about:blank",
  ];

  const chromeProc = spawn(CHROME_PATH, chromeArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let cdp = null;
  let browserCdp = null;

  try {
    const { page } = await waitForCdpEndpoint(port);
    const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    browserCdp = new CdpClient(ver.webSocketDebuggerUrl);
    await browserCdp.connect();
    const loadRes = await browserCdp.send("Extensions.loadUnpacked", { path: DIST_PATH });
    console.log(`[setup] Loaded unpacked MV3 extension via CDP: id=${loadRes.id}`);
    await sleep(800);

    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const ourTarget = targets.find((t) => String(t.url).includes(loadRes.id));
    console.log(`[setup] Extension service worker target:`, ourTarget ? `${ourTarget.type}:${ourTarget.url}` : "lazy (not yet woken)");

    cdp = new CdpClient(page.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");

    const consoleErrors = [];
    const networkEvents = [];
    let captureNetwork = false;

    cdp.on("Runtime.exceptionThrown", (params) => {
      const text = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text;
      if (text && !String(text).includes("ResizeObserver")) {
        consoleErrors.push(String(text));
      }
    });

    cdp.on("Network.requestWillBeSent", (params) => {
      if (!captureNetwork) return;
      const url = params.request?.url || "";
      if (
        url.includes(".playlist.ttvnw.net") ||
        url.includes(".hls.ttvnw.net") ||
        url.includes("usher.ttvnw.net")
      ) {
        const stackUrl =
          params.initiator?.stack?.callFrames?.[0]?.url ||
          params.initiator?.url ||
          params.initiator?.type ||
          "unknown";
        networkEvents.push({
          ts: Date.now(),
          url,
          initiatorType: params.initiator?.type || "unknown",
          initiatorUrl: stackUrl,
          isWorker:
            String(stackUrl).includes("wasmworker") ||
            String(stackUrl).includes("amazon-ivs") ||
            String(stackUrl).startsWith("blob:"),
        });
      }
    });

    // Step 1: Open Twitch directory to discover 2 live channels dynamically
    console.log("[step1] Opening Twitch directory to pick 2 live channels...");
    await cdp.send("Page.navigate", { url: "https://www.twitch.tv/directory/all" });
    await sleep(6000);

    // Check if our extension loaded on twitch.tv!
    const extLoaded = await cdp.eval(`Boolean(window.__THP_DEBUG__)`);
    if (!extLoaded) {
      throw new Error(
        "Extension MAIN world script did NOT load on twitch.tv! Check --load-extension support in this Chrome build."
      );
    }
    console.log("[step1] Extension MAIN world verified active on twitch.tv!");

    // Fetch top live English/Russian channels using Twitch's public GQL right from the page
    const liveChannels = await cdp.eval(`
      (async () => {
        const res = await fetch("https://gql.twitch.tv/gql", {
          method: "POST",
          headers: {
            "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            query: \`query { streams(first: 10) { edges { node { broadcaster { login } viewersCount } } } }\`
          })
        });
        const json = await res.json();
        return (json?.data?.streams?.edges || [])
          .map(e => e?.node?.broadcaster?.login)
          .filter(Boolean);
      })()
    `);

    if (!Array.isArray(liveChannels) || liveChannels.length < 2) {
      throw new Error(`Could not find 2 live Twitch channels: ${JSON.stringify(liveChannels)}`);
    }

    const channel1 = liveChannels[0];
    const channel2 = liveChannels[1];
    console.log(`[step1] Selected live channels: channel1=${channel1}, channel2=${channel2}`);

    // Step 2: Open channel1 and verify our HLS player takes over!
    console.log(`[step2] Navigating to https://www.twitch.tv/${channel1} ...`);
    await cdp.send("Page.navigate", { url: `https://www.twitch.tv/${channel1}` });

    let readyStateInfo = null;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      readyStateInfo = await cdp.eval(`
        (() => {
          const t = window.__THP_DEBUG__?.getTelemetry();
          const v = document.querySelector('video[data-thp-video="true"]');
          return {
            telemetry: t,
            hasVideo: Boolean(v),
            readyState: v?.readyState ?? -1,
            currentTime: v?.currentTime ?? 0,
            paused: v?.paused ?? true,
            videoWidth: v?.videoWidth ?? 0,
            videoHeight: v?.videoHeight ?? 0,
          };
        })()
      `);
      if (
        readyStateInfo.hasVideo &&
        readyStateInfo.telemetry?.status === "playing" &&
        readyStateInfo.readyState >= 3 &&
        readyStateInfo.currentTime > 0.5
      ) {
        break;
      }
    }

    console.log("[step2] Initial playback state:", JSON.stringify(readyStateInfo, null, 2));
    if (
      !readyStateInfo?.hasVideo ||
      readyStateInfo.readyState < 3 ||
      readyStateInfo.telemetry?.status !== "playing"
    ) {
      throw new Error(`HLS player failed to start playing on ${channel1}`);
    }

    // Start network capture AFTER takeover to verify ZERO duplicate traffic from Twitch's native IVS player
    networkEvents.length = 0;
    captureNetwork = true;

    const samples = [];
    for (let s = 0; s < 10; s++) {
      await sleep(2000);
      const snap = await cdp.eval(`
        (() => {
          const t = window.__THP_DEBUG__.getTelemetry();
          const ourVideo = document.querySelector('video[data-thp-video="true"]');
          const nativeVideos = [...document.querySelectorAll('video:not([data-thp-video])')];
          const nativeInfo = nativeVideos.map(v => ({
            paused: v.paused,
            muted: v.muted,
            rects: v.getClientRects().length,
            currentTime: Number(v.currentTime.toFixed(2)),
          }));
          return {
            ts: Date.now(),
            currentTime: Number((ourVideo?.currentTime ?? 0).toFixed(2)),
            paused: ourVideo?.paused,
            readyState: ourVideo?.readyState,
            playbackRate: ourVideo?.playbackRate,
            resolution: ourVideo ? ourVideo.videoWidth + "x" + ourVideo.videoHeight : "none",
            node: t.node,
            broadcasterLatencySec: t.broadcasterLatencySec,
            liveEdgeLatencySec: t.liveEdgeLatencySec,
            bufferSec: t.bufferSec,
            qualityLabel: t.qualityLabel,
            hedgedWins: t.hedgedWins,
            realStalls: t.realStalls,
            nativeInfo,
          };
        })()
      `);
      samples.push(snap);
      console.log(
        `  [t+${(s + 1) * 2}s] time=${snap.currentTime}s res=${snap.resolution} qual=${snap.qualityLabel} node=${snap.node} liveEdge=${snap.liveEdgeLatencySec}s bcast=${snap.broadcasterLatencySec}s buf=${snap.bufferSec}s stalls=${snap.realStalls} native=${JSON.stringify(snap.nativeInfo)}`
      );
    }

    captureNetwork = false;

    let cumulativePlayedSec = 0;
    for (let i = 1; i < samples.length; i++) {
      const dt = samples[i].currentTime - samples[i - 1].currentTime;
      if (dt > 0 && dt < 6) cumulativePlayedSec += dt;
    }
    const steadySamples = samples.slice(2); // allow initial 4s settle
    const resolveCtrlLat = (b, e) => {
      const hasB = typeof b === "number" && Number.isFinite(b);
      const hasE = typeof e === "number" && Number.isFinite(e);
      if (!hasE) return hasB ? Math.max(0, b) : 0;
      const edgeNorm = Math.max(0, e - 2.2);
      if (!hasB || b > e + 1.0 || b < e - 3.8) return edgeNorm;
      return Math.max(0, b);
    };
    const maxSteadyBcast = Math.max(
      ...steadySamples.map((x) => resolveCtrlLat(x.broadcasterLatencySec, x.liveEdgeLatencySec))
    );
    const minSteadyBcast = Math.min(
      ...steadySamples.map((x) => resolveCtrlLat(x.broadcasterLatencySec, x.liveEdgeLatencySec))
    );
    const anyNativeVisible = samples.some((x) => x.nativeInfo.some((n) => n.rects > 0));
    const anyNativePlaying = samples.some((x) => x.nativeInfo.some((n) => !n.paused));

    const workerMediaReqs = networkEvents.filter((e) => e.isWorker);
    const mainMediaReqs = networkEvents.filter((e) => !e.isWorker);
    console.log(
      `[step2] 20s window summary: played=${cumulativePlayedSec.toFixed(2)}s, steadyBcast=${minSteadyBcast}s..${maxSteadyBcast}s, mainReqs=${mainMediaReqs.length}, workerDuplicateReqs=${workerMediaReqs.length}, nativeVisible=${anyNativeVisible}, nativePlaying=${anyNativePlaying}`
    );

    if (cumulativePlayedSec < 12) {
      throw new Error(`Video did not advance smoothly over 18s (played=${cumulativePlayedSec.toFixed(2)}s)`);
    }
    if (maxSteadyBcast > 6.2) {
      throw new Error(`Broadcaster latency drifted above 6.2s window: ${maxSteadyBcast}s`);
    }
    if (workerMediaReqs.length > 0) {
      throw new Error(`Detected ${workerMediaReqs.length} duplicate native IVS worker requests!`);
    }
    if (anyNativeVisible || anyNativePlaying) {
      throw new Error("Native Twitch <video> was visible or playing during HLS takeover!");
    }

    // Step 3: Verify twitch-anti-spoiler-extension compatibility!
    console.log("[step3] Verifying twitch-anti-spoiler-extension compatibility...");
    const antiSpoilerCheck = await cdp.eval(`
      (() => {
        const candidates = [...document.querySelectorAll("video")]
          .filter(v => v.getClientRects().length > 0)
          .sort((a, b) => {
            const ar = a.getBoundingClientRect();
            const br = b.getBoundingClientRect();
            return br.width * br.height - ar.width * ar.height;
          });
        const selected = candidates[0] || null;
        if (!selected) return { ok: false, reason: "no visible video" };
        const isOurs = selected.hasAttribute("data-thp-video");

        // Exact readPlayerStatus fiber walk
        let el = selected;
        let fiber = null;
        for (let i = 0; el && i < 20; i++) {
          const k = Object.keys(el).find(k => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
          if (k) { fiber = el[k]; break; }
          el = el.parentElement;
        }
        let result = { kind: "unavailable" };
        let steps = 0;
        while (fiber && steps < 120) {
          steps++;
          const props = fiber.memoizedProps;
          if (props && "mediaPlayerInstance" in props) {
            const p = props.mediaPlayerInstance;
            const owned = p.getHTMLVideoElement?.();
            if (owned && owned !== selected) { result = { kind: "unavailable", reason: "mismatch" }; break; }
            const dur = p.getDuration?.();
            if (dur === Infinity) {
              const stats = p.getPlaybackStats?.();
              result = { kind: "live", latencyMs: (stats?.hlsLatencyBroadcaster ?? null) * 1000 };
              break;
            }
          }
          fiber = fiber.return;
        }
        return { ok: isOurs && result.kind === "live", isOurs, visibleVideoCount: candidates.length, result };
      })()
    `);
    console.log("[step3] Anti-spoiler probe result:", JSON.stringify(antiSpoilerCheck));
    if (!antiSpoilerCheck.ok) {
      throw new Error(`Anti-spoiler compatibility check failed: ${JSON.stringify(antiSpoilerCheck)}`);
    }

    // Step 3b: Verify exact screenshot button layout (no screenshot button!), working Theater Mode, FFZ Compressor & Live DVR Rewind!
    console.log("[step3b] Verifying exact screenshot button order, Theater Mode, FFZ Compressor & Live DVR...");
    const layoutCheck = await cdp.eval(`
      (() => {
        const groups = [...document.querySelectorAll('.thp-controls .thp-group')];
        const leftOrder = [...(groups[0]?.querySelectorAll('[data-thp-btn]') || [])].map(e => e.getAttribute('data-thp-btn'));
        const rightOrder = [...(groups[1]?.querySelectorAll('[data-thp-btn]') || [])].map(e => e.getAttribute('data-thp-btn'));
        const hasScreenshot = Boolean(document.querySelector('[data-thp-btn="screenshot"]'));
        const hasSeekbar = Boolean(document.querySelector('[data-thp-seekbar="true"]'));
        const hasLiveBadge = Boolean(document.querySelector('[data-thp-btn="live-badge"]'));
        return { leftOrder, rightOrder, hasScreenshot, hasSeekbar, hasLiveBadge };
      })()
    `);
    console.log("[step3b] Layout check:", JSON.stringify(layoutCheck));
    const expectedRight = ["quality", "clip", "settings", "theater", "reset", "pip", "fullscreen"];
    if (
      layoutCheck.hasScreenshot ||
      !layoutCheck.hasSeekbar ||
      !layoutCheck.hasLiveBadge ||
      JSON.stringify(layoutCheck.rightOrder) !== JSON.stringify(expectedRight)
    ) {
      throw new Error(`Layout mismatch: ${JSON.stringify(layoutCheck)}`);
    }

    const theatreBefore = await cdp.eval(`window.__THP_DEBUG__.isTheaterActive()`);
    await cdp.eval(`document.querySelector('[data-thp-btn="theater"]').click()`);
    await sleep(600);
    const theatreAfterOn = await cdp.eval(`window.__THP_DEBUG__.isTheaterActive()`);
    await cdp.eval(`document.querySelector('[data-thp-btn="theater"]').click()`);
    await sleep(600);
    const theatreAfterOff = await cdp.eval(`window.__THP_DEBUG__.isTheaterActive()`);
    console.log(
      `[step3b] Theater Mode toggle: before=${theatreBefore} -> click1=${theatreAfterOn} -> click2=${theatreAfterOff}`
    );
    if (theatreBefore !== false || theatreAfterOn !== true || theatreAfterOff !== false) {
      throw new Error(
        `Theater mode toggle did not work! before=${theatreBefore}, afterOn=${theatreAfterOn}, afterOff=${theatreAfterOff}`
      );
    }

    // Test FFZ Audio Compressor toggle ON -> verify active + Gain bar -> toggle OFF
    await cdp.eval(`document.querySelector('[data-thp-btn="compressor"]').click()`);
    await sleep(700);
    const compOn = await cdp.eval(`
      (() => {
        const t = window.__THP_DEBUG__.getTelemetry();
        const btn = document.querySelector('[data-thp-btn="compressor"]');
        const gainVis = document.querySelector('.thp-gain-wrap')?.classList.contains('visible');
        return { active: t.compressorActive, btnActive: btn?.classList.contains('thp-btn-active'), gainVis };
      })()
    `);
    await cdp.eval(`document.querySelector('[data-thp-btn="compressor"]').click()`);
    await sleep(700);
    const compOff = await cdp.eval(`window.__THP_DEBUG__.getTelemetry().compressorActive`);
    console.log(`[step3b] FFZ Compressor toggle: on=${JSON.stringify(compOn)}, off=${compOff}`);
    if (!compOn.active || !compOn.btnActive || !compOn.gainVis || compOff !== false) {
      throw new Error(`FFZ Compressor toggle failed: on=${JSON.stringify(compOn)}, off=${compOff}`);
    }

    // Step 3c: Test Live DVR Rewind (if channel has VOD recording enabled) -> seek -180s -> return to Live!
    const dvrMeta = await cdp.eval(`
      (() => {
        const t = window.__THP_DEBUG__.getTelemetry();
        return { dvrAvailable: t.dvrAvailable, dvrDurationSec: t.dvrDurationSec, recentLogsCount: t.recentLogs?.length || 0 };
      })()
    `);
    console.log("[step3c] DVR info:", JSON.stringify(dvrMeta));
    if (dvrMeta.dvrAvailable && dvrMeta.dvrDurationSec > 240) {
      const targetRewind = Math.max(30, dvrMeta.dvrDurationSec - 180);
      await cdp.eval(`window.__THP_DEBUG__.seekToDvr(${targetRewind})`);
      let dvrState = null;
      for (let i = 0; i < 12; i++) {
        await sleep(1000);
        dvrState = await cdp.eval(`
          (() => {
            const t = window.__THP_DEBUG__.getTelemetry();
            const v = document.querySelector('video[data-thp-video="true"]');
            const badgeText = document.querySelector('[data-thp-btn="live-badge"]')?.textContent?.trim();
            return { dvrActive: t.dvrActive, readyState: v?.readyState, currentTime: Math.round(v?.currentTime || 0), badgeText };
          })()
        `);
        if (dvrState.dvrActive && dvrState.readyState >= 3 && Math.abs(dvrState.currentTime - targetRewind) < 30) {
          break;
        }
      }
      console.log("[step3c] DVR rewound state:", JSON.stringify(dvrState));
      if (!dvrState?.dvrActive || dvrState.readyState < 3) {
        throw new Error(`DVR rewind failed: ${JSON.stringify(dvrState)}`);
      }
      // Click "В ЭФИР" badge to return to live edge!
      await cdp.eval(`document.querySelector('[data-thp-btn="live-badge"]').click()`);
      let backLive = null;
      for (let i = 0; i < 12; i++) {
        await sleep(1000);
        backLive = await cdp.eval(`
          (() => {
            const t = window.__THP_DEBUG__.getTelemetry();
            const v = document.querySelector('video[data-thp-video="true"]');
            return { dvrActive: t.dvrActive, status: t.status, readyState: v?.readyState, bcast: t.broadcasterLatencySec, buf: t.bufferSec };
          })()
        `);
        if (!backLive.dvrActive && backLive.status === "playing" && backLive.readyState >= 3) {
          break;
        }
      }
      console.log("[step3c] Returned to Live state:", JSON.stringify(backLive));
      if (backLive?.dvrActive || backLive?.readyState < 3) {
        throw new Error(`Return to Live from DVR failed: ${JSON.stringify(backLive)}`);
      }
    }

    // Step 4: Manual node switch verification
    console.log("[step4] Testing manual node switch...");
    const switchResult = await cdp.eval(`window.__THP_DEBUG__.switchNode()`);
    let postSwitch = null;
    for (let i = 0; i < 15; i++) {
      await sleep(1000);
      postSwitch = await cdp.eval(`
        (() => {
          const t = window.__THP_DEBUG__.getTelemetry();
          const v = document.querySelector('video[data-thp-video="true"]');
          return { switchResult: ${JSON.stringify(switchResult)}, status: t.status, node: t.node, nodeSwitches: t.nodeSwitches, readyState: v?.readyState, buf: t.bufferSec, bcast: t.broadcasterLatencySec };
        })()
      `);
      // Wait for steady-state playlist cadence (>= 6s after fresh mount & healthy buffer)
      if (i >= 6 && postSwitch.nodeSwitches >= 1 && postSwitch.readyState >= 3 && postSwitch.buf >= 3.5) {
        break;
      }
    }
    console.log("[step4] Post-switch state:", JSON.stringify(postSwitch));
    if (!postSwitch.nodeSwitches || postSwitch.nodeSwitches < 1 || postSwitch.readyState < 3) {
      throw new Error(`Node switch failed: ${JSON.stringify(postSwitch)}`);
    }

    // Step 5a: CHAOS / 15s Mid-Stream Stall-Injection Test (1 of every 5 CloudFront segments!)
    // Matches HANDOFF.md: proves 0 waiting stalls while hedged retry rescues 15s mid-stream hangs in <1.8s!
    console.log("[step5a] Starting CHAOS test: injecting 15s mid-stream stall on 1 of every 5 CloudFront segments...");
    await cdp.eval(`
      (() => {
        const cleanFetch = window.fetch.bind(window);

        const seenUrls = new Set();
        let segCounter = 0;
        window.__THP_CHAOS_MODE__ = "every5";
        window.__THP_CHAOS_LOG__ = [];
        window.__THP_CHAOS_STATS__ = {
          injectedStalls: 0,
          abortedByWatchdog: 0,
          hedgedPassthroughs: 0,
        };

        window.__THP_TEST_FETCH__ = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const isSegment = url.includes("cloudfront.hls.ttvnw.net") || /\\.ts(\\?|$)/i.test(url);
          const isHedge = init?.cache === "no-store";
          const t0 = performance.now();

          if (isSegment && isHedge) {
            window.__THP_CHAOS_STATS__.hedgedPassthroughs += 1;
            const res = await cleanFetch(input, init);
            window.__THP_CHAOS_LOG__.push({ kind: "hedge-hdr", status: res.status, ms: Math.round(performance.now() - t0) });
            return res;
          }

          if (isSegment && !seenUrls.has(url)) {
            seenUrls.add(url);
            segCounter += 1;
            const shouldStall =
              window.__THP_CHAOS_MODE__ === "burst"
                ? true
                : segCounter % 5 === 1;

            if (shouldStall) {
              // Fetch real CloudFront segment, send real first chunk, then freeze for 15,000ms!
              window.__THP_CHAOS_STATS__.injectedStalls += 1;
              const realRes = await cleanFetch(input, init);
              if (!realRes.ok || !realRes.body) return realRes;
              const realReader = realRes.body.getReader();

              const stalledStream = new ReadableStream({
                async start(controller) {
                  try {
                    const first = await realReader.read();
                    if (!first.done && first.value) {
                      controller.enqueue(first.value);
                    }
                    // Hang mid-stream for 15 seconds unless watchdog aborts!
                    await new Promise((resolveHang, rejectHang) => {
                      const timer = setTimeout(resolveHang, 15000);
                      init?.signal?.addEventListener("abort", () => {
                        clearTimeout(timer);
                        window.__THP_CHAOS_STATS__.abortedByWatchdog += 1;
                        window.__THP_CHAOS_LOG__.push({ kind: "stall-aborted", ms: Math.round(performance.now() - t0) });
                        realReader.cancel().catch(() => {});
                        rejectHang(new DOMException("Aborted", "AbortError"));
                      }, { once: true });
                    });
                    while (true) {
                      const { done, value } = await realReader.read();
                      if (done) break;
                      controller.enqueue(value);
                    }
                    controller.close();
                  } catch (e) {
                    try { controller.error(e); } catch {}
                  }
                },
                cancel() {
                  realReader.cancel().catch(() => {});
                }
              });

              return new Response(stalledStream, {
                status: realRes.status,
                statusText: realRes.statusText,
                headers: realRes.headers,
              });
            }
          }

          return cleanFetch(input, init);
        };
      })()
    `);

    const chaosBefore = await cdp.eval(`
      (() => {
        const t = window.__THP_DEBUG__.getTelemetry();
        const v = document.querySelector('video[data-thp-video="true"]');
        window.__THP_WAITING_EVENTS__ = 0;
        const onWaiting = () => { window.__THP_WAITING_EVENTS__ += 1; };
        v.addEventListener("waiting", onWaiting);
        window.__THP_CLEANUP_WAITING__ = () => v.removeEventListener("waiting", onWaiting);
        return {
          hedgedWins: t.hedgedWins,
          realStalls: t.realStalls,
          nodeSwitches: t.nodeSwitches,
          currentTime: v.currentTime,
        };
      })()
    `);

    await sleep(22000);

    const chaosAfter = await cdp.eval(`
      (() => {
        window.__THP_CLEANUP_WAITING__?.();
        const t = window.__THP_DEBUG__.getTelemetry();
        const v = document.querySelector('video[data-thp-video="true"]');
        const chaos = { ...window.__THP_CHAOS_STATS__ };
        const waitingEvents = window.__THP_WAITING_EVENTS__;
        return {
          hedgedWins: t.hedgedWins,
          realStalls: t.realStalls,
          waitingEvents,
          currentTime: v.currentTime,
          liveEdgeLatencySec: t.liveEdgeLatencySec,
          broadcasterLatencySec: t.broadcasterLatencySec,
          bufferSec: t.bufferSec,
          node: t.node,
          nodeSwitches: t.nodeSwitches,
          chaos,
          chaosLog: window.__THP_CHAOS_LOG__.slice(-15),
        };
      })()
    `);

    const chaosHedgedDelta = chaosAfter.hedgedWins - chaosBefore.hedgedWins;
    const chaosStallDelta = chaosAfter.realStalls - chaosBefore.realStalls;
    const chaosTimeDelta = chaosAfter.currentTime - chaosBefore.currentTime;

    console.log(
      `[step5a] CHAOS (1-in-5) RESULT: injectedStalls=${chaosAfter.chaos.injectedStalls}, abortedByWatchdog=${chaosAfter.chaos.abortedByWatchdog}, hedgedWinsDelta=${chaosHedgedDelta}, waitingEvents=${chaosAfter.waitingEvents}, realStallsDelta=${chaosStallDelta}, nodeSwitchesDelta=${chaosAfter.nodeSwitches - chaosBefore.nodeSwitches}, videoAdvanced=${chaosTimeDelta.toFixed(2)}s, bcast=${chaosAfter.broadcasterLatencySec}s, buf=${chaosAfter.bufferSec}s`
    );
    console.log("[step5a] CHAOS TIMELINE:", JSON.stringify(chaosAfter.chaosLog));

    if (chaosAfter.chaos.injectedStalls < 2) {
      throw new Error(`Expected >= 2 injected stalls, got ${chaosAfter.chaos.injectedStalls}`);
    }
    if (chaosHedgedDelta < 2) {
      throw new Error(`Expected >= 2 hedged wins rescuing stalls, got ${chaosHedgedDelta}`);
    }
    if (chaosAfter.waitingEvents > 0 || chaosStallDelta > 0) {
      throw new Error(`Video experienced stalls during 1-in-5 chaos test! waiting=${chaosAfter.waitingEvents}, realStalls=${chaosStallDelta}`);
    }
    if (chaosTimeDelta < 18) {
      throw new Error(`Video did not advance smoothly during 22s chaos test (advanced ${chaosTimeDelta.toFixed(2)}s)`);
    }
    if ((chaosAfter.broadcasterLatencySec ?? 99) > 5.5) {
      throw new Error(`Latency drifted above 5.5s during chaos test: ${chaosAfter.broadcasterLatencySec}s`);
    }

    // Step 5b: Burst degradation test -> prove automatic edge node switching fires and recovers!
    console.log("[step5b] Testing automatic node switch under burst degradation (3 consecutive stalled segments)...");
    const switchesBeforeBurst = chaosAfter.nodeSwitches;
    await cdp.eval(`window.__THP_CHAOS_MODE__ = "burst";`);
    let autoSwitched = false;
    for (let i = 0; i < 18; i++) {
      await sleep(1000);
      const t = await cdp.eval(`window.__THP_DEBUG__.getTelemetry()`);
      if (t.nodeSwitches > switchesBeforeBurst) {
        autoSwitched = true;
        console.log(`[step5b] Auto node switch triggered! nodeSwitches=${t.nodeSwitches}, node=${t.node}, status=${t.status}`);
        break;
      }
    }
    // Remove chaos hook and verify clean playback recovery
    await cdp.eval(`delete window.__THP_TEST_FETCH__;`);
    await sleep(3000);
    const postBurst = await cdp.eval(`
      (() => {
        const t = window.__THP_DEBUG__.getTelemetry();
        const v = document.querySelector('video[data-thp-video="true"]');
        return { status: t.status, node: t.node, nodeSwitches: t.nodeSwitches, readyState: v?.readyState, bcast: t.broadcasterLatencySec };
      })()
    `);
    console.log("[step5b] Post-auto-switch recovery:", JSON.stringify(postBurst));
    if (!autoSwitched || postBurst.readyState < 3) {
      throw new Error(`Auto node switch did not trigger or recover cleanly: autoSwitched=${autoSwitched}, postBurst=${JSON.stringify(postBurst)}`);
    }

    // Step 6: SPA navigation to channel2, then to /directory (deactivate check)
    console.log(`[step6] Testing SPA navigation -> /${channel2} ...`);
    await cdp.eval(`
      (() => {
        const link = document.querySelector('a[href="/${channel2}"]');
        if (link) {
          link.click();
        } else {
          window.history.pushState({}, "", "/${channel2}");
          window.dispatchEvent(new PopStateEvent("popstate"));
        }
      })()
    `);

    let ch2State = null;
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      ch2State = await cdp.eval(`
        (() => {
          const t = window.__THP_DEBUG__.getTelemetry();
          const v = document.querySelector('video[data-thp-video="true"]');
          return {
            channel: t.channel,
            status: t.status,
            node: t.node,
            readyState: v?.readyState ?? -1,
            currentTime: Number((v?.currentTime ?? 0).toFixed(2)),
          };
        })()
      `);
      if (ch2State.channel === channel2 && ch2State.status === "playing" && ch2State.currentTime > 0.5) {
        break;
      }
    }
    console.log("[step6] Channel 2 SPA state:", JSON.stringify(ch2State));
    if (ch2State?.channel !== channel2 || ch2State?.status !== "playing") {
      throw new Error(`SPA switch to ${channel2} failed: ${JSON.stringify(ch2State)}`);
    }

    // Navigate to /videos/123456 (VOD route) to verify complete disengagement!
    console.log("[step6] Testing SPA navigation to non-live /directory (clean teardown)...");
    await cdp.eval(`
      (() => {
        window.history.pushState({}, "", "/directory");
        window.dispatchEvent(new PopStateEvent("popstate"));
      })()
    `);
    await sleep(1500);
    const afterDir = await cdp.eval(`
      (() => {
        const t = window.__THP_DEBUG__.getTelemetry();
        const ourRoot = document.querySelector('[data-thp-root="true"]');
        const ourVideo = document.querySelector('video[data-thp-video="true"]');
        return { route: window.__THP_DEBUG__.getRoute(), active: t.active, hasRoot: Boolean(ourRoot), hasVideo: Boolean(ourVideo) };
      })()
    `);
    console.log("[step6] After navigating to /directory:", JSON.stringify(afterDir));
    if (afterDir.hasRoot || afterDir.hasVideo) {
      throw new Error(`Extension did not cleanly unmount on /directory: ${JSON.stringify(afterDir)}`);
    }

    console.log(`[summary] Uncaught page exceptions: ${consoleErrors.length}`);
    if (consoleErrors.length > 0) {
      console.log("  Exceptions:", consoleErrors.slice(0, 5));
    }

    console.log("\n✅ ALL LIVE CHROME + CHAOS INTEGRATION CHECKS PASSED!");
  } finally {
    cdp?.close();
    browserCdp?.close();
    try {
      chromeProc.kill();
    } catch {
      // ignore
    }
    await sleep(600);
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error("\n❌ LIVE CHROME VERIFICATION FAILED:", err);
  process.exit(1);
});
