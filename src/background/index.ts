import { resolveControllableLatencySec } from "../core/latency";
import { DEFAULT_SETTINGS, type PlayerTelemetry } from "../core/types";

const STORAGE_KEY = "thp_settings";

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const existing = await chrome.storage.local.get(STORAGE_KEY);
    if (!existing || !existing[STORAGE_KEY]) {
      await chrome.storage.local.set({ [STORAGE_KEY]: DEFAULT_SETTINGS });
    }
  } catch {
    // ignore
  }
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.type !== "THP_BADGE_UPDATE") return;
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number") return;

  const t = message.telemetry as PlayerTelemetry | undefined;
  if (!t) return;

  if (t.active && (t.status === "playing" || t.status === "loading" || t.status === "switching-node")) {
    const lat = resolveControllableLatencySec(
      t.broadcasterLatencySec,
      t.liveEdgeLatencySec
    );
    const badgeText =
      t.status === "switching-node"
        ? "SW"
        : lat !== null
          ? `${lat.toFixed(0)}s`
          : "HLS";
    const color =
      t.status === "switching-node"
        ? "#f5a623"
        : lat !== null && lat > 5.5
          ? "#eb0400"
          : "#00b874";

    chrome.action.setBadgeText({ tabId, text: badgeText }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  } else if (t.status === "error") {
    chrome.action.setBadgeText({ tabId, text: "ERR" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#eb0400" }).catch(() => {});
  } else if (t.status === "disabled") {
    chrome.action.setBadgeText({ tabId, text: "OFF" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#666670" }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  }
});
