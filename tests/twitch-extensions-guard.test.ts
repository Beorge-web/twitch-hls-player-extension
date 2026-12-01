import { describe, expect, it } from "vitest";
import { isTwitchExtensionElement } from "../src/main-world/native-player-guard";

// Minimal Element stub for node-environment unit tests
function makeMockEl(opts: {
  matches?: string[];
  queryMatch?: boolean;
}): Element {
  const matchedSelectors = new Set(opts.matches ?? []);
  return {
    matches(sel: string) {
      for (const s of matchedSelectors) {
        if (sel.includes(s)) return true;
      }
      return false;
    },
    querySelector(_sel: string) {
      return opts.queryMatch ? ({} as Element) : null;
    },
  } as unknown as Element;
}

describe("isTwitchExtensionElement", () => {
  it("detects Twitch's .video-size.passthrough-events wrapper", () => {
    const el = makeMockEl({ matches: [".video-size.passthrough-events"] });
    expect(isTwitchExtensionElement(el)).toBe(true);
  });

  it("detects wrapper divs containing .extensions-video-overlay-size-container or iframe", () => {
    const wrapper = makeMockEl({ queryMatch: true });
    expect(isTwitchExtensionElement(wrapper)).toBe(true);
  });

  it("detects direct extension overlay and dock nodes", () => {
    const overlay = makeMockEl({ matches: [".extensions-video-overlay-size-container"] });
    const dock = makeMockEl({ matches: [".extensions-dock__layout"] });
    expect(isTwitchExtensionElement(overlay)).toBe(true);
    expect(isTwitchExtensionElement(dock)).toBe(true);
  });

  it("does not misclassify native player controls or click handlers", () => {
    const controls = makeMockEl({ matches: [".player-controls"] });
    const clickHandler = makeMockEl({ matches: ["[data-a-target='player-overlay-click-handler']"] });
    expect(isTwitchExtensionElement(controls)).toBe(false);
    expect(isTwitchExtensionElement(clickHandler)).toBe(false);
  });
});
