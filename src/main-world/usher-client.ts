import { extractNodeFromMasterPlaylist } from "../core/node-health";
import {
  parseTwitchTokenMetadata,
  type CapturedAccessToken,
  type TwitchInterceptor,
} from "./twitch-interceptor";

const PUBLIC_TWITCH_WEB_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";

const PLAYBACK_ACCESS_TOKEN_QUERY = `
query PlaybackAccessToken($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) {
  streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {
    value
    signature
  }
}
`;

const LIVE_DVR_ARCHIVE_QUERY = `
query LiveDvrArchive($login: String!) {
  user(login: $login) {
    id
    stream {
      id
      createdAt
      archiveVideo {
        id
        lengthSeconds
        status
      }
    }
  }
}
`;

const CREATE_CLIP_MUTATION = `
mutation CreateClip($input: CreateClipInput!) {
  createClip(input: $input) {
    clip {
      slug
      url
    }
    error {
      code
    }
  }
}
`;

const VOD_ACCESS_TOKEN_QUERY = `
query VodPlaybackAccessToken($id: ID!) {
  videoPlaybackAccessToken(id: $id, params: {platform: "web", playerBackend: "mediaplayer", playerType: "site"}) {
    value
    signature
  }
}
`;

export interface LiveDvrInfo {
  broadcasterId: string | null;
  streamId: string | null;
  createdAtMs: number | null;
  vodId: string | null;
  lengthSeconds: number;
  available: boolean;
}

export type CreateClipResult =
  | { kind: "ok"; slug: string; url: string; editUrl: string }
  | { kind: "aborted" }
  | { kind: "unauthenticated" }
  | { kind: "disabled"; reason: string }
  | { kind: "error"; reason: string };

export interface VodDvrPlaylistResult {
  masterUrl: string;
  manifestText: string;
}

export type UsherFetchResult =
  | {
      kind: "live";
      masterUrl: string;
      manifestText: string;
      node: string | null;
      probeAttempts: number;
    }
  | {
      kind: "offline";
      reason: string;
    }
  | {
      kind: "error";
      reason: string;
    };

export interface FetchMasterOptions {
  /** Edge node names to avoid when probing usher (e.g. degraded `eun11`) */
  avoidNodes?: string[];
  /** Force requesting a brand-new GQL PlaybackAccessToken */
  forceFreshToken?: boolean;
  /** Maximum usher probes to try to land on a non-avoided node (default 4) */
  maxNodeProbes?: number;
  /** Wait briefly for Twitch's own GQL token before issuing our own (ms) */
  waitForInterceptedMs?: number;
  signal?: AbortSignal;
}

export class UsherClient {
  private readonly interceptor: TwitchInterceptor;

  constructor(interceptor: TwitchInterceptor) {
    this.interceptor = interceptor;
  }

  public async fetchMasterPlaylist(
    channel: string,
    options: FetchMasterOptions = {}
  ): Promise<UsherFetchResult> {
    const normalizedChannel = channel.trim().toLowerCase();
    const avoidSet = new Set((options.avoidNodes ?? []).map((n) => n.toLowerCase()));
    const maxProbes = Math.max(1, avoidSet.size > 0 ? (options.maxNodeProbes ?? 4) : 1);

    let token = await this.resolveAccessToken(
      normalizedChannel,
      Boolean(options.forceFreshToken),
      options.waitForInterceptedMs ?? 900,
      options.signal
    );

    if (!token) {
      return { kind: "error", reason: "Failed to acquire Twitch PlaybackAccessToken" };
    }

    let bestFallback: {
      masterUrl: string;
      manifestText: string;
      node: string | null;
      probeAttempts: number;
    } | null = null;
    let retriedAuth = false;

    for (let attempt = 1; attempt <= maxProbes; attempt++) {
      if (options.signal?.aborted) {
        return { kind: "error", reason: "Aborted" };
      }

      const masterUrl = buildUsherUrl(normalizedChannel, token.token, token.signature);
      const response = await this.fetchWithTimeout(masterUrl, 3500, options.signal);

      if (!response) {
        if (attempt < maxProbes) {
          await sleep(200, options.signal);
          continue;
        }
        return bestFallback
          ? { kind: "live", ...bestFallback }
          : { kind: "error", reason: "Usher request timed out" };
      }

      if (response.status === 404) {
        return { kind: "offline", reason: "Channel is offline" };
      }

      if ((response.status === 401 || response.status === 403) && !retriedAuth) {
        retriedAuth = true;
        this.interceptor.invalidateToken(normalizedChannel);
        const refreshed = await this.requestGqlToken(normalizedChannel, options.signal);
        if (refreshed) {
          token = refreshed;
          attempt -= 1; // retry this probe with fresh token
          continue;
        }
        return { kind: "error", reason: `Usher rejected token (HTTP ${response.status})` };
      }

      if (!response.ok) {
        if (attempt < maxProbes) {
          await sleep(250, options.signal);
          continue;
        }
        return bestFallback
          ? { kind: "live", ...bestFallback }
          : { kind: "error", reason: `Usher HTTP ${response.status}` };
      }

      const manifestText = await response.text();
      if (!manifestText.includes("#EXTM3U") || !manifestText.includes("#EXT-X-STREAM-INF")) {
        return { kind: "offline", reason: "Empty or non-live master playlist" };
      }

      const node = extractNodeFromMasterPlaylist(manifestText);
      const candidate = {
        masterUrl,
        manifestText,
        node,
        probeAttempts: attempt,
      };
      bestFallback = candidate;

      if (!node || !avoidSet.has(node.toLowerCase())) {
        return { kind: "live", ...candidate };
      }

      // Usher handed back an avoided node (e.g. eun11 again); wait briefly and re-roll session
      if (attempt < maxProbes) {
        await sleep(220, options.signal);
      }
    }

    if (bestFallback) {
      return { kind: "live", ...bestFallback };
    }

    return { kind: "error", reason: "Unable to load live manifest from usher" };
  }

  /**
   * Fetches stream uptime (`createdAt`) and active VOD archive (`archiveVideo.id`)
   * so the player can provide seamless Live DVR Rewind when VOD recording is enabled.
   */
  public async fetchLiveDvrInfo(
    channel: string,
    signal?: AbortSignal
  ): Promise<LiveDvrInfo | null> {
    if (signal?.aborted) return null;
    const json = await this.postGql<{
      data?: {
        user?: {
          id?: string;
          stream?: {
            id?: string;
            createdAt?: string;
            archiveVideo?: {
              id?: string;
              lengthSeconds?: number;
              status?: string;
            } | null;
          } | null;
        } | null;
      };
    }>(
      {
        operationName: "LiveDvrArchive",
        query: LIVE_DVR_ARCHIVE_QUERY,
        variables: { login: channel.trim().toLowerCase() },
      },
      signal
    );

    const user = json?.data?.user;
    const stream = user?.stream;
    if (!stream) return null;

    const createdAtMs = stream.createdAt ? Date.parse(stream.createdAt) : NaN;
    const validCreatedAt = Number.isFinite(createdAtMs) ? createdAtMs : null;
    const archive = stream.archiveVideo;
    const vodId = archive?.id ? String(archive.id) : null;
    const lengthSeconds =
      typeof archive?.lengthSeconds === "number" && Number.isFinite(archive.lengthSeconds)
        ? archive.lengthSeconds
        : validCreatedAt
          ? Math.max(0, Math.floor((Date.now() - validCreatedAt) / 1000))
          : 0;

    return {
      broadcasterId: user?.id ? String(user.id) : null,
      streamId: stream.id ?? null,
      createdAtMs: validCreatedAt,
      vodId,
      lengthSeconds,
      available: Boolean(vodId),
    };
  }

  /**
   * Creates a live Twitch clip at `offsetSeconds` using the user's in-memory session headers.
   * Returns `unauthenticated` if no OAuth token has been observed on the page.
   */
  public async createClip(params: {
    broadcasterId: string;
    broadcastId: string;
    offsetSeconds: number;
    signal?: AbortSignal;
  }): Promise<CreateClipResult> {
    if (params.signal?.aborted) {
      return { kind: "aborted" };
    }

    const auth = this.interceptor.getAuthHeaders();
    if (!auth.authorization) {
      return { kind: "unauthenticated" };
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Client-ID": auth.clientId || PUBLIC_TWITCH_WEB_CLIENT_ID,
      Authorization: auth.authorization,
    };
    if (auth.clientIntegrity) headers["Client-Integrity"] = auth.clientIntegrity;
    if (auth.deviceId) headers["X-Device-Id"] = auth.deviceId;
    if (auth.clientSessionId) headers["Client-Session-Id"] = auth.clientSessionId;

    const json = await this.sendGqlOnce<{
      data?: {
        createClip?: {
          clip?: { slug?: string; url?: string } | null;
          error?: { code?: string } | null;
        } | null;
      };
      errors?: Array<{ message?: string }>;
    }>(
      {
        operationName: "CreateClip",
        query: CREATE_CLIP_MUTATION,
        variables: {
          input: {
            broadcasterID: params.broadcasterId,
            broadcastID: params.broadcastId,
            offsetSeconds: Math.max(0, Math.floor(params.offsetSeconds)),
          },
        },
      },
      headers,
      "include",
      params.signal
    );

    if (params.signal?.aborted) {
      return { kind: "aborted" };
    }

    if (!json) {
      return { kind: "error", reason: "Не удалось связаться с Twitch GQL" };
    }

    const res = json.data?.createClip;
    if (res?.clip?.slug) {
      const slug = String(res.clip.slug);
      const url = res.clip.url ? String(res.clip.url) : `https://clips.twitch.tv/${slug}`;
      return {
        kind: "ok",
        slug,
        url,
        editUrl: `https://clips.twitch.tv/${encodeURIComponent(slug)}/edit`,
      };
    }

    const errCode = String(res?.error?.code || "").toUpperCase();
    const errMsg =
      json.errors?.[0]?.message ||
      (errCode ? `Twitch: ${errCode}` : "Не удалось создать клип");

    if (
      errCode.includes("UNAUTH") ||
      /unauth|login|logged/i.test(errMsg)
    ) {
      return { kind: "unauthenticated" };
    }
    if (
      errCode.includes("DISABLED") ||
      errCode.includes("FORBIDDEN") ||
      errCode.includes("RESTRICTED") ||
      /disabled|forbidden|not allowed|permission/i.test(errMsg)
    ) {
      return { kind: "disabled", reason: errMsg };
    }

    return { kind: "error", reason: errMsg };
  }

  /**
   * Acquires a VOD playback token and fetches the live-growing `index-dvr.m3u8` master playlist
   * from `usher.ttvnw.net/vod/<vodId>.m3u8`.
   */
  public async fetchVodDvrPlaylist(
    vodId: string,
    signal?: AbortSignal
  ): Promise<VodDvrPlaylistResult | null> {
    if (signal?.aborted) return null;

    const json = await this.postGql<{
      data?: {
        videoPlaybackAccessToken?: { value?: string; signature?: string } | null;
      };
    }>(
      {
        operationName: "VodPlaybackAccessToken",
        query: VOD_ACCESS_TOKEN_QUERY,
        variables: { id: vodId },
      },
      signal
    );

    const tok = json?.data?.videoPlaybackAccessToken;
    if (!tok?.value || !tok?.signature) return null;

    const masterUrl = buildVodUsherUrl(vodId, tok.value, tok.signature);
    const res = await this.fetchWithTimeout(masterUrl, 4000, signal);
    if (!res || !res.ok) return null;

    const manifestText = await res.text();
    if (!manifestText.includes("#EXTM3U") || !manifestText.includes("#EXT-X-STREAM-INF")) {
      return null;
    }

    return { masterUrl, manifestText };
  }

  private async postGql<T>(
    payload: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T | null> {
    if (signal?.aborted) return null;

    const auth = this.interceptor.getAuthHeaders();
    const hasCustomAuth = Boolean(auth.authorization || auth.clientIntegrity);

    // Attempt 1: with user's captured auth headers (supports subscriber-only VODs / Turbo)
    if (hasCustomAuth) {
      const authedHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        "Client-ID": auth.clientId || PUBLIC_TWITCH_WEB_CLIENT_ID,
      };
      if (auth.authorization) authedHeaders["Authorization"] = auth.authorization;
      if (auth.clientIntegrity) authedHeaders["Client-Integrity"] = auth.clientIntegrity;
      if (auth.deviceId) authedHeaders["X-Device-Id"] = auth.deviceId;
      if (auth.clientSessionId) authedHeaders["Client-Session-Id"] = auth.clientSessionId;

      const authedRes = await this.sendGqlOnce<T & { errors?: unknown[]; data?: unknown }>(
        payload,
        authedHeaders,
        "include",
        signal
      );
      if (authedRes && authedRes.data && (!authedRes.errors || authedRes.errors.length === 0)) {
        return authedRes;
      }
      if (signal?.aborted) return null;
    }

    // Attempt 2 (or primary for logged-out): clean public Twitch web Client-ID without Client-Integrity
    // Avoids GQL rejecting non-persisted queries when Client-Integrity is stale or strict.
    return this.sendGqlOnce<T>(
      payload,
      {
        "Content-Type": "application/json",
        "Client-ID": PUBLIC_TWITCH_WEB_CLIENT_ID,
      },
      "omit",
      signal
    );
  }

  private async sendGqlOnce<T>(
    payload: Record<string, unknown>,
    headers: Record<string, string>,
    credentials: RequestCredentials,
    signal?: AbortSignal
  ): Promise<T | null> {
    if (signal?.aborted) return null;
    const rawFetch = this.interceptor.getRawFetch();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), 4500);

    try {
      const res = await rawFetch("https://gql.twitch.tv/gql", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        credentials,
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async resolveAccessToken(
    channel: string,
    forceFresh: boolean,
    waitForInterceptedMs: number,
    signal?: AbortSignal
  ): Promise<CapturedAccessToken | null> {
    if (signal?.aborted) return null;

    if (!forceFresh) {
      const existing = this.interceptor.getFreshToken(channel);
      if (existing) return existing;

      if (waitForInterceptedMs > 0) {
        const awaited = await this.interceptor.waitForToken(
          channel,
          waitForInterceptedMs,
          signal
        );
        if (signal?.aborted) return null;
        if (awaited) return awaited;
      }
    }

    if (signal?.aborted) return null;
    return this.requestGqlToken(channel, signal);
  }

  private async requestGqlToken(
    channel: string,
    signal?: AbortSignal
  ): Promise<CapturedAccessToken | null> {
    if (signal?.aborted) return null;
    const auth = this.interceptor.getAuthHeaders();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Client-ID": auth.clientId || PUBLIC_TWITCH_WEB_CLIENT_ID,
    };
    if (auth.authorization) headers["Authorization"] = auth.authorization;
    if (auth.clientIntegrity) headers["Client-Integrity"] = auth.clientIntegrity;
    if (auth.deviceId) headers["X-Device-Id"] = auth.deviceId;
    if (auth.clientSessionId) headers["Client-Session-Id"] = auth.clientSessionId;

    const body = JSON.stringify({
      operationName: "PlaybackAccessToken",
      query: PLAYBACK_ACCESS_TOKEN_QUERY,
      variables: {
        isLive: true,
        login: channel,
        isVod: false,
        vodID: "",
        playerType: "site",
      },
    });

    const rawFetch = this.interceptor.getRawFetch();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), 4500);

    try {
      const res = await rawFetch("https://gql.twitch.tv/gql", {
        method: "POST",
        headers,
        body,
        credentials: "include",
        signal: controller.signal,
      });

      if (!res.ok) return null;
      const json = (await res.json()) as {
        data?: { streamPlaybackAccessToken?: { value?: string; signature?: string } };
      };
      const tok = json?.data?.streamPlaybackAccessToken;
      if (!tok?.value || !tok?.signature) return null;

      const meta = parseTwitchTokenMetadata(tok.value);
      const entry: CapturedAccessToken = {
        channel: meta.channel || channel,
        token: tok.value,
        signature: tok.signature,
        capturedAt: Date.now(),
        expiresAt: meta.expiresAt ?? Date.now() + 18 * 60 * 1000,
      };
      this.interceptor.storeToken(entry);
      return entry;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async fetchWithTimeout(
    url: string,
    timeoutMs: number,
    externalSignal?: AbortSignal
  ): Promise<Response | null> {
    if (externalSignal?.aborted) return null;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const fetchFn = this.interceptor.getRawFetch();
      return await fetchFn(url, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    }
  }
}

export function buildUsherUrl(
  channel: string,
  token: string,
  signature: string
): string {
  const randomP = Math.floor(1_000_000 + Math.random() * 8_999_999);
  const playSessionId = randomHex(32);

  const params = new URLSearchParams({
    acmb: "e30=",
    allow_source: "true",
    allow_audio_only: "true",
    fast_bread: "true",
    p: String(randomP),
    play_session_id: playSessionId,
    player_backend: "mediaplayer",
    playlist_include_framerate: "true",
    reassignments_supported: "true",
    sig: signature,
    supported_codecs: "avc1",
    token,
    cdm: "wv",
    player_version: "1.32.0",
  });

  return `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8?${params.toString()}`;
}

export function buildVodUsherUrl(
  vodId: string,
  token: string,
  signature: string
): string {
  const randomP = Math.floor(1_000_000 + Math.random() * 8_999_999);
  const playSessionId = randomHex(32);

  const params = new URLSearchParams({
    allow_source: "true",
    allow_audio_only: "true",
    nauth: token,
    nauthsig: signature,
    p: String(randomP),
    play_session_id: playSessionId,
    player_backend: "mediaplayer",
    playlist_include_framerate: "true",
    reassignments_supported: "true",
    supported_codecs: "avc1",
    cdm: "wv",
    player_version: "1.32.0",
  });

  return `https://usher.ttvnw.net/vod/${encodeURIComponent(vodId)}.m3u8?${params.toString()}`;
}

function randomHex(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, length);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
