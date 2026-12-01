import { describe, expect, it } from "vitest";

import { normalizeBrowserUrl } from "@/stores/browser";

describe("normalizeBrowserUrl", () => {
  it("keeps absolute urls", () => {
    expect(normalizeBrowserUrl("https://www.baidu.com/")).toBe("https://www.baidu.com/");
  });

  it("adds https for bare domains", () => {
    expect(normalizeBrowserUrl("www.baidu.com")).toBe("https://www.baidu.com");
    expect(normalizeBrowserUrl("github.com/zen")).toBe("https://github.com/zen");
  });

  it("adds http for localhost", () => {
    expect(normalizeBrowserUrl("localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeBrowserUrl("127.0.0.1:3000/app")).toBe("http://127.0.0.1:3000/app");
    expect(normalizeBrowserUrl("[::1]:10011")).toBe("http://[::1]:10011");
  });

  it.each([
    ["example.com?debug=1", "https://example.com?debug=1"],
    ["example.com#top", "https://example.com#top"],
    ["localhost:5173?debug=1", "http://localhost:5173?debug=1"],
    ["[::1]:3000#top", "http://[::1]:3000#top"],
    ["0.0.0.0:5173", "http://0.0.0.0:5173"],
    ["192.168.1.9:8080/app", "http://192.168.1.9:8080/app"],
    ["172.16.20.5:3000?debug=1", "http://172.16.20.5:3000?debug=1"],
    ["10.1.2.3:8000#top", "http://10.1.2.3:8000#top"],
    ["printer.local:631", "http://printer.local:631"],
    ["172.32.1.9:8080", "https://172.32.1.9:8080"],
    ["file:///tmp/plan.html", "file:///tmp/plan.html"],
    ["javascript:alert(1)", "https://www.bing.com/search?q=javascript%3Aalert(1)"],
  ])("normalizes %s without adding protocols", (raw, expected) => {
    expect(normalizeBrowserUrl(raw)).toBe(expected);
  });

  it("falls back to search for non-url text", () => {
    expect(normalizeBrowserUrl("百度")).toBe(
      "https://www.bing.com/search?q=%E7%99%BE%E5%BA%A6",
    );
    expect(normalizeBrowserUrl("electron webcontentsview")).toBe(
      "https://www.bing.com/search?q=electron%20webcontentsview",
    );
  });

  it("returns empty for blank", () => {
    expect(normalizeBrowserUrl("   ")).toBe("");
  });
});
