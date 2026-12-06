import { describe, expect, it } from "vitest";
import type {
  CapturedAccessToken,
  TwitchInterceptor,
} from "../src/main-world/twitch-interceptor";
import { UsherClient } from "../src/main-world/usher-client";

const SAMPLE_MASTER = `#EXTM3U
#EXT-X-TWITCH-INFO:NODE="euc12"
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,VIDEO="chunked"
https://video-weaver.euc12.hls.ttvnw.net/v1/playlist/abc.m3u8
`;

function createMockInterceptor(options: {
  auth?: { authorization?: string; clientIntegrity?: string; clientId?: string };
  fetchImpl: typeof fetch;
  lateToken?: CapturedAccessToken | null;
}): TwitchInterceptor {
  let storedToken: CapturedAccessToken | null = null;
  let waitCalls = 0;

  return {
    getAuthHeaders: () => ({
      clientId: options.auth?.clientId ?? "kimne78kx3ncx6brgo4mv6wki5h1ko",
      authorization: options.auth?.authorization,
      clientIntegrity: options.auth?.clientIntegrity,
    }),
    getRawFetch: () => options.fetchImpl,
    getFreshToken: () => storedToken,
    storeToken: (tok: CapturedAccessToken) => {
      storedToken = tok;
    },
    invalidateToken: () => {
      storedToken = null;
    },
    waitForToken: async () => {
      waitCalls += 1;
      // Only supply late token on the second wait (after direct GQL failed)
      if (waitCalls >= 2 && options.lateToken) {
        storedToken = options.lateToken;
        return options.lateToken;
      }
      return null;
    },
  } as unknown as TwitchInterceptor;
}

describe("UsherClient bootstrap resilience", () => {
  it("falls back to clean public Client-ID when authed Client-Integrity GQL token fails", async () => {
    const gqlCalls: Array<{ hasIntegrity: boolean; credentials: RequestCredentials | undefined }> = [];

    const client = new UsherClient(
      createMockInterceptor({
        auth: {
          authorization: "OAuth fake-session",
          clientIntegrity: "stale-integrity-token",
        },
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("gql.twitch.tv/gql")) {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            gqlCalls.push({
              hasIntegrity: Boolean(headers["Client-Integrity"]),
              credentials: init?.credentials,
            });
            const parsed = JSON.parse(String(init?.body ?? "{}")) as {
              query?: string;
              variables?: Record<string, unknown>;
            };
            // Guard against GraphQL unused-variable validation failures on Twitch GQL
            expect(parsed.query).not.toContain("$vodID");
            expect(parsed.query).not.toContain("$isVod");
            expect(Object.keys(parsed.variables ?? {}).sort()).toEqual(["login", "playerType"]);
            if (headers["Client-Integrity"]) {
              return new Response(
                JSON.stringify({ errors: [{ message: "failed integrity check" }] }),
                { status: 400, headers: { "Content-Type": "application/json" } }
              );
            }
            return new Response(
              JSON.stringify({
                data: {
                  streamPlaybackAccessToken: {
                    value: JSON.stringify({ channel: "setsuko", expires: Math.floor(Date.now() / 1000) + 600 }),
                    signature: "sig-public-ok",
                  },
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }

          return new Response(SAMPLE_MASTER, { status: 200 });
        }) as typeof fetch,
      })
    );

    const res = await client.fetchMasterPlaylist("setsuko", {
      waitForInterceptedMs: 0,
    });

    expect(res.kind).toBe("live");
    expect(gqlCalls).toEqual([
      { hasIntegrity: true, credentials: "include" },
      { hasIntegrity: false, credentials: "omit" },
    ]);
  });

  it("retries transient Usher 502 once even on initial startup with no avoided nodes", async () => {
    let usherAttempts = 0;

    const client = new UsherClient(
      createMockInterceptor({
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("gql.twitch.tv/gql")) {
            return new Response(
              JSON.stringify({
                data: {
                  streamPlaybackAccessToken: {
                    value: JSON.stringify({ channel: "setsuko", expires: Math.floor(Date.now() / 1000) + 600 }),
                    signature: "sig-ok",
                  },
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }

          usherAttempts += 1;
          if (usherAttempts === 1) {
            return new Response("Bad Gateway", { status: 502 });
          }
          return new Response(SAMPLE_MASTER, { status: 200 });
        }) as typeof fetch,
      })
    );

    const res = await client.fetchMasterPlaylist("setsuko", {
      avoidNodes: [],
      waitForInterceptedMs: 0,
    });

    expect(usherAttempts).toBe(2);
    expect(res.kind).toBe("live");
  });

  it("recovers using late intercepted native token if direct GQL fails", async () => {
    const client = new UsherClient(
      createMockInterceptor({
        lateToken: {
          channel: "setsuko",
          token: JSON.stringify({ channel: "setsuko", expires: Math.floor(Date.now() / 1000) + 600 }),
          signature: "sig-native-late",
          capturedAt: Date.now(),
          expiresAt: Date.now() + 600_000,
        },
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("gql.twitch.tv/gql")) {
            return new Response("Service Unavailable", { status: 503 });
          }
          return new Response(SAMPLE_MASTER, { status: 200 });
        }) as typeof fetch,
      })
    );

    const res = await client.fetchMasterPlaylist("setsuko", {
      waitForInterceptedMs: 10,
    });

    expect(res.kind).toBe("live");
  });
});
