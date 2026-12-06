import { describe, it, expect, vi } from "vitest";
import { UsherClient } from "../src/main-world/usher-client";
import type { TwitchInterceptor } from "../src/main-world/twitch-interceptor";

function makeInterceptor(opts: {
  authorization?: string | null;
  fetchImpl?: typeof fetch;
}): TwitchInterceptor {
  return {
    getAuthHeaders: () => ({
      clientId: "kimne78kx3ncx6brgo4mv6wki5h1ko",
      authorization: opts.authorization ?? null,
      clientIntegrity: null,
      deviceId: null,
      clientSessionId: null,
    }),
    getRawFetch: () => opts.fetchImpl ?? vi.fn(),
  } as unknown as TwitchInterceptor;
}

describe("UsherClient.createClip", () => {
  it("returns unauthenticated when no OAuth header was captured", async () => {
    const fetchMock = vi.fn();
    const client = new UsherClient(makeInterceptor({ authorization: null, fetchImpl: fetchMock }));

    const res = await client.createClip({
      broadcasterId: "12345",
      broadcastId: "99999",
      offsetSeconds: 420,
    });

    expect(res).toEqual({ kind: "unauthenticated" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates a clip and returns slug + editUrl when GQL succeeds", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: {
            createClip: {
              clip: {
                slug: "AwesomePlayClipSlug",
                url: "https://clips.twitch.tv/AwesomePlayClipSlug",
              },
              error: null,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const client = new UsherClient(
      makeInterceptor({ authorization: "OAuth fake-token", fetchImpl: fetchMock })
    );

    const res = await client.createClip({
      broadcasterId: "12345",
      broadcastId: "99999",
      offsetSeconds: 420.9,
    });

    expect(res).toEqual({
      kind: "ok",
      slug: "AwesomePlayClipSlug",
      url: "https://clips.twitch.tv/AwesomePlayClipSlug",
      editUrl: "https://clips.twitch.tv/AwesomePlayClipSlug/edit",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].body));
    expect(body.variables.input).toEqual({
      broadcasterID: "12345",
      broadcastID: "99999",
      offsetSeconds: 420,
    });
  });

  it("maps disabled/forbidden clip errors to kind: disabled", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: {
            createClip: {
              clip: null,
              error: { code: "CLIPS_DISABLED" },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const client = new UsherClient(
      makeInterceptor({ authorization: "OAuth fake-token", fetchImpl: fetchMock })
    );

    const res = await client.createClip({
      broadcasterId: "12345",
      broadcastId: "99999",
      offsetSeconds: 100,
    });

    expect(res).toEqual({
      kind: "disabled",
      reason: "Twitch: CLIPS_DISABLED",
    });
  });

  it("returns aborted when AbortSignal aborts mid-flight during SPA navigation", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      controller.abort();
      if (init?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const client = new UsherClient(
      makeInterceptor({ authorization: "OAuth fake-token", fetchImpl: fetchMock })
    );

    const res = await client.createClip({
      broadcasterId: "12345",
      broadcastId: "99999",
      offsetSeconds: 100,
      signal: controller.signal,
    });

    expect(res).toEqual({ kind: "aborted" });
  });
});
