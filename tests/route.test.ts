import { describe, it, expect } from "vitest";
import { parseTwitchRoute } from "../src/core/route";

describe("parseTwitchRoute", () => {
  it("recognizes live channel routes", () => {
    expect(parseTwitchRoute("/nenormova")).toEqual({
      kind: "live-channel",
      channel: "nenormova",
    });
    expect(parseTwitchRoute("/Strogo/")).toEqual({
      kind: "live-channel",
      channel: "strogo",
    });
    expect(parseTwitchRoute("/esl_cs2")).toEqual({
      kind: "live-channel",
      channel: "esl_cs2",
    });
  });

  it("leaves VODs and clips on native Twitch player", () => {
    expect(parseTwitchRoute("/videos/2299112233")).toEqual({
      kind: "vod",
      channel: null,
    });
    expect(parseTwitchRoute("/nenormova/videos")).toEqual({
      kind: "vod",
      channel: "nenormova",
    });
    expect(parseTwitchRoute("/nenormova/video/2299112233")).toEqual({
      kind: "vod",
      channel: "nenormova",
    });
    expect(parseTwitchRoute("/nenormova/clip/FunnyClipSlug")).toEqual({
      kind: "clip",
      channel: "nenormova",
    });
    expect(parseTwitchRoute("/clip/FunnyClipSlug")).toEqual({
      kind: "clip",
      channel: null,
    });
  });

  it("ignores homepage, directory, settings, channel subpages, and non-main subdomains", () => {
    expect(parseTwitchRoute("/").kind).toBe("other");
    expect(parseTwitchRoute("/directory").kind).toBe("other");
    expect(parseTwitchRoute("/directory/following").kind).toBe("other");
    expect(parseTwitchRoute("/settings/profile").kind).toBe("other");
    expect(parseTwitchRoute("/moderator/nenormova").kind).toBe("other");
    expect(parseTwitchRoute("/nenormova/about").kind).toBe("other");
    expect(parseTwitchRoute("/nenormova/schedule").kind).toBe("other");
    expect(parseTwitchRoute("/ShortClipSlug", "clips.twitch.tv").kind).toBe("other");
    expect(parseTwitchRoute("/docs", "dev.twitch.tv").kind).toBe("other");
    expect(parseTwitchRoute("/nenormova", "www.twitch.tv")).toEqual({
      kind: "live-channel",
      channel: "nenormova",
    });
  });
});
