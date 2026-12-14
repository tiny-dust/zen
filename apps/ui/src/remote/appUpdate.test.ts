import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appUpdate, checkAppUpdate, installAppUpdate } from "./appUpdate";

const updater = vi.hoisted(() => ({
  appInfo: vi.fn(),
  addListener: vi.fn(),
  install: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => "android" },
  registerPlugin: () => updater,
}));

const first = "https://a.example.test";
const second = "https://b.example.test";
const request = vi.fn();
const manifest = (versionCode: number) => ({
  ok: true,
  json: async () => ({
    versionCode, versionName: String(versionCode), sha256: "a".repeat(64),
    url: `${first}/update/${versionCode}.apk`, notes: "",
  }),
});

beforeEach(() => {
  vi.stubGlobal("fetch", request);
  request.mockReset();
  updater.appInfo.mockReset().mockResolvedValue({ versionCode: 1, versionName: "1" });
  updater.install.mockReset();
  updater.addListener.mockReset().mockResolvedValue({ remove: async () => undefined });
});

afterEach(async () => {
  await checkAppUpdate(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Android 更新检查", () => {
  it("同源请求去重，切换来源立即检查新中继并忽略旧响应", async () => {
    let release!: () => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(manifest(5)); }))
      .mockResolvedValueOnce(manifest(2));
    const previous = checkAppUpdate(first);
    await checkAppUpdate(first);
    await checkAppUpdate(second);
    release();
    await previous;
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith(`${second}/update/android.json`, expect.anything());
    expect(appUpdate.next.value?.versionCode).toBe(2);
  });

  it("解绑时即使旧设备还在读取本机版本，迟到结果也不能恢复更新提示", async () => {
    request.mockResolvedValueOnce(manifest(4));
    let release!: () => void;
    updater.appInfo.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ versionCode: 1, versionName: "1" });
    }));
    const pending = checkAppUpdate(first);
    await vi.waitFor(() => expect(updater.appInfo).toHaveBeenCalled());
    await checkAppUpdate(null);
    release();
    await pending;
    expect(appUpdate.next.value).toBeNull();
  });

  it("换源后即便新源不可用，也不继续展示或启动旧源的安装包", async () => {
    request.mockResolvedValueOnce(manifest(3)).mockResolvedValueOnce({ ok: false });
    await checkAppUpdate(first);
    expect(appUpdate.next.value?.versionCode).toBe(3);
    let release!: () => void;
    updater.addListener.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ remove: async () => undefined });
    }));
    const installing = installAppUpdate();
    await checkAppUpdate(second);
    release();
    await installing;
    expect(updater.install).not.toHaveBeenCalled();
    expect(appUpdate.next.value).toBeNull();
    expect(appUpdate.busy.value).toBe(false);
    expect(appUpdate.percent.value).toBeNull();
    expect(appUpdate.error.value).toBe("");
  });

  it("原生版本查询超时后可重试，第一次的迟到结果不会替换新清单", async () => {
    vi.useFakeTimers();
    request.mockResolvedValueOnce(manifest(4)).mockResolvedValueOnce(manifest(2));
    let release!: () => void;
    updater.appInfo.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ versionCode: 1, versionName: "1" });
    }));
    const previous = checkAppUpdate(first);
    await vi.advanceTimersByTimeAsync(8_001);
    await checkAppUpdate(first);
    release();
    await previous;
    expect(request).toHaveBeenCalledTimes(2);
    expect(appUpdate.next.value?.versionCode).toBe(2);
  });
});
