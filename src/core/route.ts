const RESERVED_TOP_LEVEL_SEGMENTS = new Set([
  "",
  "activate",
  "broadcast",
  "clip",
  "clips",
  "collections",
  "dashboard",
  "directory",
  "downloads",
  "drops",
  "embed",
  "extensions",
  "following",
  "friends",
  "inventory",
  "jobs",
  "login",
  "manager",
  "messages",
  "moderator",
  "p",
  "payments",
  "popout",
  "prime",
  "products",
  "search",
  "settings",
  "signup",
  "store",
  "subscriptions",
  "team",
  "teams",
  "turbo",
  "u",
  "videos",
  "wallet",
]);

const CHANNEL_LOGIN_RE = /^[a-z0-9_]{1,25}$/;

export interface TwitchRoute {
  kind: "live-channel" | "vod" | "clip" | "other";
  channel: string | null;
}

/**
 * Parses a Twitch pathname (and optional hostname) and determines whether the page
 * is a live channel page (where our HLS engine should activate) or a VOD / Clip / non-channel page
 * (where Twitch's native player must remain completely untouched).
 */
export function parseTwitchRoute(pathname: string, hostname?: string): TwitchRoute {
  if (hostname) {
    const host = hostname.toLowerCase();
    if (host !== "www.twitch.tv" && host !== "twitch.tv") {
      return { kind: "other", channel: null };
    }
  }
  const segments = pathname
    .split("/")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (segments.length === 0) {
    return { kind: "other", channel: null };
  }

  const [first, second] = segments;

  if (first === "videos") {
    return { kind: "vod", channel: null };
  }

  if (first === "clip" || first === "clips") {
    return { kind: "clip", channel: null };
  }

  if (RESERVED_TOP_LEVEL_SEGMENTS.has(first)) {
    return { kind: "other", channel: null };
  }

  if (!CHANNEL_LOGIN_RE.test(first)) {
    return { kind: "other", channel: null };
  }

  // Only bare /<channel> is a live channel player page.
  // Subpaths like /<channel>/videos, /<channel>/clip/..., /<channel>/about, /<channel>/schedule
  // must stay on native Twitch UI/player.
  if (segments.length === 1) {
    return { kind: "live-channel", channel: first };
  }

  if (second === "video" || second === "videos") {
    return { kind: "vod", channel: first };
  }

  if (second === "clip" || second === "clips") {
    return { kind: "clip", channel: first };
  }

  return { kind: "other", channel: first };
}
