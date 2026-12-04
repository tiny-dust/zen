import { afterEach, describe, expect, it, vi } from "vitest";

import { httpFetch, networkErrorMessage } from "./http-fetch";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("networkErrorMessage", () => {
  it("展开 undici fetch failed 的 cause 链", () => {
    const error = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7890"), {
        code: "ECONNREFUSED",
      }),
    });
    const message = networkErrorMessage(error);
    expect(message).toContain("connect ECONNREFUSED 127.0.0.1:7890");
    expect(message).toContain("ECONNREFUSED");
    expect(message).not.toContain("fetch failed");
  });

  it("AggregateError 取首个子错误", () => {
    const error = new TypeError("fetch failed", {
      cause: new AggregateError(
        [Object.assign(new Error("getaddrinfo ENOTFOUND api.example.com"), { code: "ENOTFOUND" })],
        "fetch failed",
      ),
    });
    const message = networkErrorMessage(error);
    expect(message).toContain("getaddrinfo ENOTFOUND api.example.com");
  });

  it("无 cause 时保留原始信息", () => {
    expect(networkErrorMessage(new Error("服务不可用"))).toContain("服务不可用");
  });
});

describe("httpFetch", () => {
  it("非 Electron 环境走 globalThis.fetch，测试可 stub", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await httpFetch("https://example.com/models");
    expect(fetchMock).toHaveBeenCalledWith("https://example.com/models", undefined);
    expect(await response.text()).toBe("ok");
  });
});
