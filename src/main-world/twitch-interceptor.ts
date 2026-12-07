export interface CapturedAccessToken {
  channel: string;
  token: string;
  signature: string;
  capturedAt: number;
  expiresAt: number;
}

export interface CapturedAuthHeaders {
  clientId?: string;
  authorization?: string;
  clientIntegrity?: string;
  deviceId?: string;
  clientSessionId?: string;
}

type TokenListener = (token: CapturedAccessToken) => void;

const TOKEN_DEFAULT_TTL_MS = 18 * 60 * 1000; // Twitch tokens typically live ~20 min
const ALLOWED_GQL_HEADERS = [
  ["client-id", "clientId"],
  ["authorization", "authorization"],
  ["client-integrity", "clientIntegrity"],
  ["x-device-id", "deviceId"],
  ["client-session-id", "clientSessionId"],
] as const;

/**
 * Intercepts Twitch's own `window.fetch` calls in MAIN world at `document_start` to:
 * 1. Passively capture `streamPlaybackAccessToken` (value + signature) already fetched by Twitch
 *    with the user's Twitch Turbo / subscriptions / Client-Integrity.
 * 2. Keep GQL request headers strictly in memory (never logged, never persisted) so we can refresh
 *    tokens or switch edge nodes transparently.
 * 3. Expose the clean original `fetch` for our own transport requests.
 */
export class TwitchInterceptor {
  private originalFetch: typeof fetch;
  private installed = false;
  private tokensByChannel = new Map<string, CapturedAccessToken>();
  private authHeaders: CapturedAuthHeaders = {};
  private listeners = new Set<TokenListener>();

  constructor() {
    this.originalFetch = window.fetch.bind(window);
  }

  public install(): void {
    if (this.installed) return;
    this.installed = true;

    const nativeFetch = this.originalFetch;
    const self = this;

    const wrappedFetch: typeof fetch = function (
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> {
      const url = extractUrl(input);

      if (url && isGqlUrl(url)) {
        self.captureHeadersFromRequest(input, init);
        const bodyHint = extractBodyString(init?.body);
        const maybeTokenRequest =
          !bodyHint ||
          bodyHint.includes("PlaybackAccessToken") ||
          bodyHint.includes("streamPlaybackAccessToken");

        const promise = nativeFetch(input, init);
        if (maybeTokenRequest) {
          promise
            .then((response) => {
              if (!response.ok) return;
              const contentType = response.headers.get("content-type") || "";
              if (!contentType.includes("json")) return;
              response
                .clone()
                .json()
                .then((json) => self.inspectGqlResponse(json))
                .catch(() => {});
            })
            .catch(() => {});
        }
        return promise;
      }

      if (url && isUsherLiveUrl(url)) {
        self.inspectUsherUrl(url);
      }

      return nativeFetch(input, init);
    };

    try {
      Object.defineProperty(window, "fetch", {
        value: wrappedFetch,
        writable: true,
        configurable: true,
      });
    } catch {
      window.fetch = wrappedFetch;
    }
  }

  public hasTestFetchHook(): boolean {
    return (
      typeof (window as unknown as { __THP_TEST_FETCH__?: typeof fetch }).__THP_TEST_FETCH__ ===
      "function"
    );
  }

  /**
   * Returns the raw transport fetch function (supports optional chaos/test hook in Chrome tests).
   */
  public getTransportFetch(): typeof fetch {
    const maybeTestHook = (
      window as unknown as { __THP_TEST_FETCH__?: typeof fetch }
    ).__THP_TEST_FETCH__;
    if (typeof maybeTestHook === "function") {
      return maybeTestHook;
    }
    return this.originalFetch;
  }

  public getRawFetch(): typeof fetch {
    return this.originalFetch;
  }

  public getAuthHeaders(): Readonly<CapturedAuthHeaders> {
    return { ...this.authHeaders };
  }

  public getFreshToken(channel: string): CapturedAccessToken | null {
    const key = channel.toLowerCase();
    const entry = this.tokensByChannel.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt - 45_000) {
      this.tokensByChannel.delete(key);
      return null;
    }
    return entry;
  }

  public invalidateToken(channel: string): void {
    this.tokensByChannel.delete(channel.toLowerCase());
  }

  public storeToken(entry: CapturedAccessToken): void {
    const normalized: CapturedAccessToken = {
      ...entry,
      channel: entry.channel.toLowerCase(),
    };
    this.tokensByChannel.set(normalized.channel, normalized);
    for (const listener of this.listeners) {
      try {
        listener(normalized);
      } catch {
        // ignore listener errors
      }
    }
  }

  public waitForToken(
    channel: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<CapturedAccessToken | null> {
    const existing = this.getFreshToken(channel);
    if (existing) return Promise.resolve(existing);

    const target = channel.toLowerCase();
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(null);
        return;
      }

      let done = false;
      const cleanup = (result: CapturedAccessToken | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.listeners.delete(onToken);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const onToken: TokenListener = (tok) => {
        if (tok.channel === target) {
          cleanup(tok);
        }
      };

      const onAbort = () => cleanup(null);
      const timer = setTimeout(() => cleanup(null), timeoutMs);

      this.listeners.add(onToken);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private captureHeadersFromRequest(input: RequestInfo | URL, init?: RequestInit): void {
    try {
      const merged = new Headers();
      if (input instanceof Request) {
        input.headers.forEach((v, k) => merged.set(k, v));
      }
      if (init?.headers) {
        const initHeaders = new Headers(init.headers);
        initHeaders.forEach((v, k) => merged.set(k, v));
      }

      for (const [headerName, fieldName] of ALLOWED_GQL_HEADERS) {
        const val = merged.get(headerName);
        if (val && val.trim()) {
          this.authHeaders[fieldName] = val.trim();
        }
      }
    } catch {
      // Never interfere with Twitch's own fetch calls
    }
  }

  private inspectGqlResponse(payload: unknown): void {
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const data = (item as Record<string, unknown>).data;
      if (!data || typeof data !== "object") continue;
      const tokenObj = (data as Record<string, unknown>).streamPlaybackAccessToken;
      if (!tokenObj || typeof tokenObj !== "object") continue;

      const value = (tokenObj as Record<string, unknown>).value;
      const signature = (tokenObj as Record<string, unknown>).signature;
      if (typeof value !== "string" || typeof signature !== "string") continue;

      const parsed = parseTwitchTokenMetadata(value);
      if (!parsed.channel) continue;

      this.storeToken({
        channel: parsed.channel,
        token: value,
        signature,
        capturedAt: Date.now(),
        expiresAt: parsed.expiresAt ?? Date.now() + TOKEN_DEFAULT_TTL_MS,
      });
    }
  }

  private inspectUsherUrl(rawUrl: string): void {
    try {
      const parsedUrl = new URL(rawUrl);
      const match = parsedUrl.pathname.match(/\/api\/channel\/hls\/([^/]+)\.m3u8$/i);
      if (!match) return;
      const channel = decodeURIComponent(match[1]).toLowerCase();
      const token = parsedUrl.searchParams.get("token");
      const signature = parsedUrl.searchParams.get("sig");
      if (!token || !signature) return;

      const meta = parseTwitchTokenMetadata(token);
      this.storeToken({
        channel: meta.channel || channel,
        token,
        signature,
        capturedAt: Date.now(),
        expiresAt: meta.expiresAt ?? Date.now() + TOKEN_DEFAULT_TTL_MS,
      });
    } catch {
      // ignore malformed URLs
    }
  }
}

export function parseTwitchTokenMetadata(tokenValue: string): {
  channel: string | null;
  expiresAt: number | null;
} {
  try {
    const parsed = JSON.parse(tokenValue) as Record<string, unknown>;
    const channel =
      typeof parsed.channel === "string" && parsed.channel.trim()
        ? parsed.channel.trim().toLowerCase()
        : null;
    const expires =
      typeof parsed.expires === "number" && Number.isFinite(parsed.expires)
        ? parsed.expires * 1000
        : null;
    return { channel, expiresAt: expires };
  } catch {
    return { channel: null, expiresAt: null };
  }
}

function extractUrl(input: RequestInfo | URL): string | null {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return null;
}

function extractBodyString(body: BodyInit | null | undefined): string | null {
  if (typeof body === "string") return body;
  return null;
}

function isGqlUrl(url: string): boolean {
  return url.includes("gql.twitch.tv/gql");
}

function isUsherLiveUrl(url: string): boolean {
  return url.includes("usher.ttvnw.net/api/channel/hls/");
}
