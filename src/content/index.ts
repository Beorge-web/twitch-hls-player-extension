import { resolveControllableLatencySec } from "../core/latency";
import {
  BRIDGE_SOURCE,
  clampSettings,
  createEmptyTelemetry,
  DEFAULT_SETTINGS,
  type BridgeCommand,
  type ContentToMainMessage,
  type ExtensionSettings,
  type MainToContentMessage,
  type PlayerTelemetry,
} from "../core/types";

const STORAGE_KEY = "thp_settings";

let currentSettings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let latestTelemetry: PlayerTelemetry = createEmptyTelemetry();
let lastBadgeKey = "";

function computeBadgeKey(t: PlayerTelemetry): string {
  const lat = resolveControllableLatencySec(
    t.broadcasterLatencySec,
    t.liveEdgeLatencySec
  );
  const roundedLat = lat !== null ? lat.toFixed(0) : "none";
  return `${t.active ? 1 : 0}|${t.status}|${roundedLat}`;
}

function postToMain(msg: ContentToMainMessage): void {
  window.postMessage(msg, "*");
}

async function loadAndSendSettings(): Promise<void> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    currentSettings = clampSettings(
      (stored?.[STORAGE_KEY] as Partial<ExtensionSettings>) ?? {}
    );
  } catch {
    currentSettings = { ...DEFAULT_SETTINGS };
  }

  postToMain({
    source: BRIDGE_SOURCE,
    direction: "content->main",
    type: "SETTINGS",
    payload: currentSettings,
    initial: true,
  });
}

async function saveSettingsPatch(patch: Partial<ExtensionSettings>): Promise<void> {
  currentSettings = clampSettings({ ...currentSettings, ...patch });
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: currentSettings });
  } catch {
    // ignore storage errors on unloaded context
  }
}

// Listen for messages from MAIN world
window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window) return;
  const msg = event.data as MainToContentMessage | undefined;
  if (!msg || msg.source !== BRIDGE_SOURCE || msg.direction !== "main->content") {
    return;
  }

  if (msg.type === "READY") {
    void loadAndSendSettings();
  } else if (msg.type === "TELEMETRY") {
    latestTelemetry = msg.payload;
    const badgeKey = computeBadgeKey(latestTelemetry);
    if (badgeKey !== lastBadgeKey) {
      lastBadgeKey = badgeKey;
      try {
        chrome.runtime
          .sendMessage({
            type: "THP_BADGE_UPDATE",
            telemetry: latestTelemetry,
          })
          .catch(() => {});
      } catch {
        // ignore if extension context invalidated
      }
    }
  } else if (msg.type === "SAVE_SETTINGS") {
    void saveSettingsPatch(msg.payload);
  }
});

// Listen for storage updates from popup or other tabs
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes[STORAGE_KEY]) return;
  const next = clampSettings(
    (changes[STORAGE_KEY].newValue as Partial<ExtensionSettings>) ?? {}
  );
  currentSettings = next;
  postToMain({
    source: BRIDGE_SOURCE,
    direction: "content->main",
    type: "SETTINGS",
    payload: currentSettings,
    initial: false,
  });
});

// Listen for popup/background requests
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "THP_GET_STATE") {
    postToMain({
      source: BRIDGE_SOURCE,
      direction: "content->main",
      type: "COMMAND",
      command: { action: "GET_TELEMETRY" },
    });
    sendResponse({
      settings: currentSettings,
      telemetry: latestTelemetry,
    });
    return true;
  }

  if (message.type === "THP_COMMAND" && message.command) {
    postToMain({
      source: BRIDGE_SOURCE,
      direction: "content->main",
      type: "COMMAND",
      command: message.command as BridgeCommand,
    });
    sendResponse({ ok: true });
    return true;
  }

  return false;
});

// Immediately push settings at document_start
void loadAndSendSettings();
