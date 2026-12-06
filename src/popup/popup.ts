import "./popup.css";
import { resolveControllableLatencySec } from "../core/latency";
import {
  clampCompressorSettings,
  clampSettings,
  DEFAULT_SETTINGS,
  type ExtensionSettings,
  type PlayerTelemetry,
  type QualityPreference,
  type TelemetryLogEntry,
} from "../core/types";

const STORAGE_KEY = "thp_settings";

const els = {
  statusDot: document.getElementById("statusDot") as HTMLSpanElement,
  channelSubtitle: document.getElementById("channelSubtitle") as HTMLParagraphElement,
  enabledToggle: document.getElementById("enabledToggle") as HTMLInputElement,
  tabMainBtn: document.getElementById("tabMainBtn") as HTMLButtonElement,
  tabLogsBtn: document.getElementById("tabLogsBtn") as HTMLButtonElement,
  logsBadge: document.getElementById("logsBadge") as HTMLSpanElement,
  panelMain: document.getElementById("panelMain") as HTMLDivElement,
  panelLogs: document.getElementById("panelLogs") as HTMLDivElement,
  switchNodeBtn: document.getElementById("switchNodeBtn") as HTMLButtonElement,
  errorBanner: document.getElementById("errorBanner") as HTMLDivElement,
  mNode: document.getElementById("mNode") as HTMLSpanElement,
  mLatency: document.getElementById("mLatency") as HTMLSpanElement,
  mBuffer: document.getElementById("mBuffer") as HTMLSpanElement,
  mQuality: document.getElementById("mQuality") as HTMLSpanElement,
  mHedged: document.getElementById("mHedged") as HTMLSpanElement,
  mSwitchesStalls: document.getElementById("mSwitchesStalls") as HTMLSpanElement,
  latencyRange: document.getElementById("latencyRange") as HTMLInputElement,
  latencyVal: document.getElementById("latencyVal") as HTMLElement,
  stallRange: document.getElementById("stallRange") as HTMLInputElement,
  stallVal: document.getElementById("stallVal") as HTMLElement,
  playlistRange: document.getElementById("playlistRange") as HTMLInputElement,
  playlistVal: document.getElementById("playlistVal") as HTMLElement,
  qualitySelect: document.getElementById("qualitySelect") as HTMLSelectElement,
  compressorToggle: document.getElementById("compressorToggle") as HTMLInputElement,
  gainRange: document.getElementById("gainRange") as HTMLInputElement,
  gainVal: document.getElementById("gainVal") as HTMLElement,
  autoSwitchToggle: document.getElementById("autoSwitchToggle") as HTMLInputElement,
  hudPillToggle: document.getElementById("hudPillToggle") as HTMLInputElement,
  filterAllBtn: document.getElementById("filterAllBtn") as HTMLButtonElement,
  filterDropsBtn: document.getElementById("filterDropsBtn") as HTMLButtonElement,
  clearLogsBtn: document.getElementById("clearLogsBtn") as HTMLButtonElement,
  sumWatchdog: document.getElementById("sumWatchdog") as HTMLElement,
  sumHedged: document.getElementById("sumHedged") as HTMLElement,
  sumNodes: document.getElementById("sumNodes") as HTMLElement,
  sumStalls: document.getElementById("sumStalls") as HTMLElement,
  logList: document.getElementById("logList") as HTMLDivElement,
};

let currentSettings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let activeTabId: number | null = null;
let latestTelemetry: PlayerTelemetry | null = null;
let dropsOnlyFilter = false;
let lastLogsRenderKey = "";

function setActiveTab(tab: "main" | "logs"): void {
  const isMain = tab === "main";
  els.tabMainBtn.classList.toggle("active", isMain);
  els.tabMainBtn.setAttribute("aria-selected", String(isMain));
  els.tabLogsBtn.classList.toggle("active", !isMain);
  els.tabLogsBtn.setAttribute("aria-selected", String(!isMain));
  els.panelMain.classList.toggle("active", isMain);
  els.panelLogs.classList.toggle("active", !isMain);
}

function renderSettings(s: ExtensionSettings): void {
  els.enabledToggle.checked = s.enabled;
  els.latencyRange.value = String(s.targetLatencySec);
  els.latencyVal.textContent = `${s.targetLatencySec.toFixed(1)}с`;
  els.stallRange.value = String(s.stallTimeoutMs);
  els.stallVal.textContent = `${s.stallTimeoutMs}мс`;
  els.playlistRange.value = String(s.playlistTimeoutMs);
  els.playlistVal.textContent = `${s.playlistTimeoutMs}мс`;
  els.qualitySelect.value = s.qualityPreference;
  els.compressorToggle.checked = s.compressor.enabled;
  els.gainRange.value = String(Math.min(2, s.compressor.gain));
  els.gainVal.textContent = `${Math.round(s.compressor.gain * 100)}%`;
  els.autoSwitchToggle.checked = s.autoSwitchNode;
  els.hudPillToggle.checked = s.showHudPill;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function renderLogs(t: PlayerTelemetry | null): void {
  const allLogs: TelemetryLogEntry[] = t?.recentLogs ?? [];
  const dropCount = allLogs.filter((e) => e.kind !== "info").length;
  const hasErrors = allLogs.some((e) => e.kind === "error" || e.kind === "stall");

  els.logsBadge.textContent = String(dropCount);
  els.logsBadge.classList.toggle("has-events", dropCount > 0 && !hasErrors);
  els.logsBadge.classList.toggle("has-errors", hasErrors);

  els.sumWatchdog.textContent = String(t?.stallTriggers ?? 0);
  els.sumHedged.textContent = String(t?.hedgedWins ?? 0);
  els.sumNodes.textContent = String(t?.nodeSwitches ?? 0);
  els.sumStalls.textContent = String(t?.realStalls ?? 0);

  const visible = dropsOnlyFilter
    ? allLogs.filter((e) => e.kind !== "info")
    : allLogs;

  const renderKey = `${dropsOnlyFilter ? "d" : "a"}:${visible.map((e) => e.id).join(",")}`;
  if (renderKey === lastLogsRenderKey) return;
  lastLogsRenderKey = renderKey;

  els.logList.innerHTML = "";
  if (visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "log-empty";
    empty.textContent = dropsOnlyFilter
      ? "Дропов и срабатываний watchdog пока нет — всё стабильно."
      : "Пока нет событий — откройте live-стрим Twitch.";
    els.logList.appendChild(empty);
    return;
  }

  // Show newest events on top
  for (let i = visible.length - 1; i >= 0; i--) {
    const entry = visible[i];
    const row = document.createElement("div");
    row.className = "log-row";

    const dot = document.createElement("span");
    dot.className = `log-dot ${entry.kind}`;

    const time = document.createElement("span");
    time.className = "log-time";
    time.textContent = formatTime(entry.ts);

    const msg = document.createElement("span");
    msg.className = "log-msg";
    msg.textContent = entry.message;

    row.append(dot, time, msg);
    els.logList.appendChild(row);
  }
}

function renderTelemetry(t: PlayerTelemetry | null): void {
  latestTelemetry = t;
  els.statusDot.classList.remove("live", "warn", "error");
  els.errorBanner.hidden = true;
  els.errorBanner.textContent = "";

  if (!t || !t.channel) {
    els.channelSubtitle.textContent = "Откройте live-стрим на twitch.tv";
    els.switchNodeBtn.textContent = "Сбросить плеер";
    els.switchNodeBtn.disabled = true;
    els.mNode.textContent = "—";
    els.mLatency.textContent = "—";
    els.mBuffer.textContent = "—";
    els.mQuality.textContent = "—";
    els.mHedged.textContent = "0";
    els.mSwitchesStalls.textContent = "0 / 0";
    renderLogs(null);
    return;
  }

  if (t.active && t.status === "playing") {
    els.statusDot.classList.add("live");
    els.channelSubtitle.textContent = `twitch.tv/${t.channel} · HLS активен`;
  } else if (t.status === "switching-node" || t.status === "loading") {
    els.statusDot.classList.add("warn");
    els.channelSubtitle.textContent = `twitch.tv/${t.channel} · ${t.status === "switching-node" ? "Смена ноды..." : "Загрузка..."}`;
  } else if (t.status === "error") {
    els.statusDot.classList.add("error");
    els.channelSubtitle.textContent = `twitch.tv/${t.channel} · Ошибка запуска`;
    els.errorBanner.textContent =
      t.lastError || "Не удалось подключиться к HLS — работает родной плеер Twitch";
    els.errorBanner.hidden = false;
  } else if (t.status === "disabled") {
    els.channelSubtitle.textContent = `twitch.tv/${t.channel} · Родной плеер`;
  } else if (t.status === "offline") {
    els.channelSubtitle.textContent = `twitch.tv/${t.channel} · Офлайн`;
  } else {
    els.channelSubtitle.textContent = `twitch.tv/${t.channel} · Ожидание`;
  }

  const isError = t.status === "error";
  els.switchNodeBtn.textContent = isError ? "Повторить" : "Сбросить плеер";
  els.switchNodeBtn.disabled = !t.active && !isError;
  els.mNode.textContent = t.node ?? "—";
  const lat = resolveControllableLatencySec(
    t.broadcasterLatencySec,
    t.liveEdgeLatencySec
  );
  els.mLatency.textContent = lat !== null ? `${lat.toFixed(1)}с` : "—";
  els.mBuffer.textContent = t.active ? `${t.bufferSec.toFixed(1)}с` : "—";
  els.mQuality.textContent = t.active ? t.qualityLabel.replace(" (Source)", "") : "—";
  els.mHedged.textContent = String(t.hedgedWins);
  els.mSwitchesStalls.textContent = `${t.nodeSwitches} / ${t.realStalls}`;

  renderLogs(t);
}

async function savePatch(patch: Partial<ExtensionSettings>): Promise<void> {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const latest = clampSettings(
    (stored?.[STORAGE_KEY] as Partial<ExtensionSettings>) ?? currentSettings
  );
  currentSettings = clampSettings({ ...latest, ...patch });
  renderSettings(currentSettings);
  await chrome.storage.local.set({ [STORAGE_KEY]: currentSettings });
}

async function pollActiveTab(): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url?.includes("twitch.tv")) {
      activeTabId = null;
      renderTelemetry(null);
      return;
    }
    activeTabId = tab.id;
    const res = await chrome.tabs.sendMessage(tab.id, { type: "THP_GET_STATE" });
    if (res?.telemetry) {
      renderTelemetry(res.telemetry as PlayerTelemetry);
    }
  } catch {
    renderTelemetry(null);
  }
}

async function init(): Promise<void> {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  currentSettings = clampSettings(
    (stored?.[STORAGE_KEY] as Partial<ExtensionSettings>) ?? {}
  );
  renderSettings(currentSettings);

  els.tabMainBtn.addEventListener("click", () => setActiveTab("main"));
  els.tabLogsBtn.addEventListener("click", () => setActiveTab("logs"));

  els.filterAllBtn.addEventListener("click", () => {
    dropsOnlyFilter = false;
    els.filterAllBtn.classList.add("active");
    els.filterDropsBtn.classList.remove("active");
    lastLogsRenderKey = "";
    renderLogs(latestTelemetry);
  });

  els.filterDropsBtn.addEventListener("click", () => {
    dropsOnlyFilter = true;
    els.filterDropsBtn.classList.add("active");
    els.filterAllBtn.classList.remove("active");
    lastLogsRenderKey = "";
    renderLogs(latestTelemetry);
  });

  els.clearLogsBtn.addEventListener("click", () => {
    if (activeTabId === null) return;
    chrome.tabs
      .sendMessage(activeTabId, {
        type: "THP_COMMAND",
        command: { action: "CLEAR_LOGS" },
      })
      .catch(() => {});
  });

  els.enabledToggle.addEventListener("change", () => {
    void savePatch({ enabled: els.enabledToggle.checked });
  });

  els.latencyRange.addEventListener("input", () => {
    void savePatch({ targetLatencySec: Number.parseFloat(els.latencyRange.value) });
  });

  els.stallRange.addEventListener("input", () => {
    void savePatch({ stallTimeoutMs: Number.parseInt(els.stallRange.value, 10) });
  });

  els.playlistRange.addEventListener("input", () => {
    void savePatch({ playlistTimeoutMs: Number.parseInt(els.playlistRange.value, 10) });
  });

  els.qualitySelect.addEventListener("change", () => {
    void savePatch({ qualityPreference: els.qualitySelect.value as QualityPreference });
  });

  els.compressorToggle.addEventListener("change", () => {
    void savePatch({
      compressor: clampCompressorSettings({
        ...currentSettings.compressor,
        enabled: els.compressorToggle.checked,
      }),
    });
  });

  els.gainRange.addEventListener("input", () => {
    void savePatch({
      compressor: clampCompressorSettings({
        ...currentSettings.compressor,
        gain: Number.parseFloat(els.gainRange.value),
      }),
    });
  });

  els.autoSwitchToggle.addEventListener("change", () => {
    void savePatch({ autoSwitchNode: els.autoSwitchToggle.checked });
  });

  els.hudPillToggle.addEventListener("change", () => {
    void savePatch({ showHudPill: els.hudPillToggle.checked });
  });

  els.switchNodeBtn.addEventListener("click", () => {
    if (activeTabId === null) return;
    chrome.tabs
      .sendMessage(activeTabId, {
        type: "THP_COMMAND",
        command: { action: "RESET_PLAYER" },
      })
      .catch(() => {});
  });

  await pollActiveTab();
  setInterval(() => void pollActiveTab(), 1000);
}

void init();
