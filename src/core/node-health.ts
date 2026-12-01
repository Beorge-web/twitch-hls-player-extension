export interface DegradationEvent {
  timestamp: number;
  weight: number;
  reason: "segment-stall" | "playlist-stall" | "segment-error" | "playlist-error";
}

export interface NodeHealthOptions {
  /** Sliding window length in ms (default 20_000ms) */
  windowMs?: number;
  /** Weighted event score threshold in sliding window to trigger node switch (default 3) */
  degradeThreshold?: number;
  /** Minimum cooldown between automatic node switches in ms (default 12_000ms) */
  switchCooldownMs?: number;
  /** How long a degraded node stays blacklisted in ms (default 120_000ms) */
  blacklistTtlMs?: number;
  /** Clock provider for deterministic unit testing */
  now?: () => number;
}

export interface NodeHealthSnapshot {
  currentNode: string | null;
  recentScore: number;
  recentEvents: number;
  blacklistedNodes: string[];
}

/**
 * Extracts a short, human-readable Twitch playlist edge node identifier from a URL.
 *
 * Examples:
 * - https://eun11.playlist.ttvnw.net/v1/playlist/...             -> "eun11"
 * - https://video-weaver.eun12.hls.ttvnw.net/v1/playlist/...     -> "eun12"
 * - https://video-edge-abc123.arn03.abs.hls.ttvnw.net/...        -> "arn03"
 * - https://video-weaver.fra05.hls.ttvnw.net/...                 -> "fra05"
 */
export function extractPlaylistNode(url: string): string | null {
  try {
    const { hostname } = new URL(url);
    const host = hostname.toLowerCase();

    // Pattern 1: <node>.playlist.ttvnw.net (e.g. eun11.playlist.ttvnw.net)
    const directPlaylist = host.match(/^([a-z]{2,6}\d{1,3})\.playlist\.ttvnw\.net$/);
    if (directPlaylist) return directPlaylist[1];

    // Pattern 2: video-weaver.<node>.hls.ttvnw.net or video-edge-xxx.<node>.abs.hls.ttvnw.net
    const weaverOrEdge = host.match(/\.([a-z]{2,6}\d{1,3})\.(?:abs\.)?hls\.ttvnw\.net$/);
    if (weaverOrEdge) return weaverOrEdge[1];

    // Pattern 3: any <pop> subdomain before playlist/hls.ttvnw.net
    const genericTtvnw = host.match(/(?:^|\.)([a-z]{2,6}\d{1,3})\.[^.]*\.ttvnw\.net$/);
    if (genericTtvnw) return genericTtvnw[1];

    // Fallback: first subdomain of *.ttvnw.net (excluding usher)
    if (host.endsWith(".ttvnw.net") && !host.startsWith("usher.")) {
      return host.split(".")[0] || host;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Extracts the first playlist edge node mentioned in an HLS master playlist (.m3u8 text).
 */
export function extractNodeFromMasterPlaylist(m3u8Text: string): string | null {
  const lines = m3u8Text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const node = extractPlaylistNode(line);
    if (node) return node;
  }
  return null;
}

/**
 * Tracks sliding-window health of the active Twitch edge playlist node.
 * When a node like `eun11` accumulates repeated stall-watchdog triggers or failures
 * within the sliding window, it marks the node degraded and recommends switching.
 */
export class NodeHealthTracker {
  private readonly windowMs: number;
  private readonly degradeThreshold: number;
  private readonly switchCooldownMs: number;
  private readonly blacklistTtlMs: number;
  private readonly now: () => number;

  private currentNode: string | null = null;
  private events: DegradationEvent[] = [];
  private blacklist = new Map<string, number>(); // node -> expiry timestamp
  private lastSwitchAt = -Infinity;

  constructor(options: NodeHealthOptions = {}) {
    this.windowMs = options.windowMs ?? 20_000;
    this.degradeThreshold = options.degradeThreshold ?? 4;
    this.switchCooldownMs = options.switchCooldownMs ?? 12_000;
    this.blacklistTtlMs = options.blacklistTtlMs ?? 120_000;
    this.now = options.now ?? (() => Date.now());
  }

  public setCurrentNode(node: string | null): void {
    if (node && node !== this.currentNode) {
      this.currentNode = node;
      // Clear stale events from previous node
      this.events = [];
    } else if (node === null) {
      this.currentNode = null;
    }
  }

  public getCurrentNode(): string | null {
    return this.currentNode;
  }

  public observeUrl(url: string): string | null {
    const node = extractPlaylistNode(url);
    if (node && node !== this.currentNode) {
      this.setCurrentNode(node);
    }
    return this.currentNode;
  }

  /**
   * Records a stall/error event and returns true if automatic node switch should fire now.
   */
  public recordDegradation(reason: DegradationEvent["reason"]): boolean {
    const ts = this.now();
    this.prune(ts);

    const weight =
      reason === "segment-error" || reason === "playlist-error"
        ? 2.0
        : reason === "playlist-stall"
          ? 1.5
          : 1.0;

    this.events.push({ timestamp: ts, weight, reason });

    const score = this.getRecentScore(ts);
    const cooldownOk = ts - this.lastSwitchAt >= this.switchCooldownMs;

    if (score >= this.degradeThreshold && cooldownOk) {
      if (this.currentNode) {
        this.blacklist.set(this.currentNode, ts + this.blacklistTtlMs);
      }
      this.lastSwitchAt = ts;
      this.events = [];
      return true;
    }

    return false;
  }

  /**
   * Manually marks the current node as avoided (e.g. when user clicks "Сменить ноду").
   */
  public markNodeAvoided(node: string | null = this.currentNode): void {
    const ts = this.now();
    if (node) {
      this.blacklist.set(node, ts + this.blacklistTtlMs);
    }
    this.lastSwitchAt = ts;
    this.events = [];
  }

  public isBlacklisted(node: string): boolean {
    const ts = this.now();
    this.pruneBlacklist(ts);
    return this.blacklist.has(node);
  }

  public getBlacklistedNodes(): string[] {
    const ts = this.now();
    this.pruneBlacklist(ts);
    return Array.from(this.blacklist.keys());
  }

  public getSnapshot(): NodeHealthSnapshot {
    const ts = this.now();
    this.prune(ts);
    return {
      currentNode: this.currentNode,
      recentScore: this.getRecentScore(ts),
      recentEvents: this.events.length,
      blacklistedNodes: this.getBlacklistedNodes(),
    };
  }

  public reset(clearBlacklist = false): void {
    this.currentNode = null;
    this.events = [];
    this.lastSwitchAt = -Infinity;
    if (clearBlacklist) {
      this.blacklist.clear();
    }
  }

  private getRecentScore(ts: number): number {
    this.prune(ts);
    return this.events.reduce((sum, e) => sum + e.weight, 0);
  }

  private prune(ts: number): void {
    const cutoff = ts - this.windowMs;
    if (this.events.length > 0) {
      this.events = this.events.filter((e) => e.timestamp >= cutoff);
    }
    this.pruneBlacklist(ts);
  }

  private pruneBlacklist(ts: number): void {
    for (const [node, expiresAt] of this.blacklist.entries()) {
      if (expiresAt <= ts) {
        this.blacklist.delete(node);
      }
    }
  }
}
