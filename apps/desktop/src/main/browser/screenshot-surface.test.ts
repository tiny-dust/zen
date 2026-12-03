import { describe, expect, it } from "vitest";

import { canCaptureSurface, FALLBACK_SURFACE, screenshotFailureMessage, surfaceBounds } from "./browser-utils";

describe("截图前的可截表面判断", () => {
  it("可见且尺寸非 0 才允许截图", () => {
    expect(canCaptureSurface(true, { width: 800, height: 600 })).toBe(true);
  });

  it("隐藏、无视图、尺寸为 0 或 1px 都判定为不可截", () => {
    expect(canCaptureSurface(false, { width: 800, height: 600 })).toBe(false);
    expect(canCaptureSurface(true, null)).toBe(false);
    expect(canCaptureSurface(true, { width: 0, height: 600 })).toBe(false);
    expect(canCaptureSurface(true, { width: 1, height: 1 })).toBe(false);
  });
});

describe("截图失败提示", () => {
  it("给出可操作步骤并保留原始错误", () => {
    const message = screenshotFailureMessage("UnknownVizError");
    expect(message).toContain("切到前台");
    expect(message).toContain("浏览器面板已展开");
    expect(message).toContain("UnknownVizError");
  });

  it("没有原始错误时不追加括号", () => {
    expect(screenshotFailureMessage("")).not.toContain("原始错误");
  });
});

describe("agent 操作页面的矩形选择", () => {
  it("沿用手板推来的真实尺寸，避免页面按 0×0 布局", () => {
    expect(surfaceBounds({ width: 640, height: 480 })).toEqual({ x: 0, y: 0, width: 640, height: 480 });
  });

  it("没有有效尺寸时退回兜底视口", () => {
    expect(surfaceBounds(null)).toEqual({ x: 0, y: 0, ...FALLBACK_SURFACE });
    expect(surfaceBounds({ width: 0, height: 0 })).toEqual({ x: 0, y: 0, ...FALLBACK_SURFACE });
  });

  it("取整，避免亚像素尺寸被合成器丢弃", () => {
    expect(surfaceBounds({ width: 640.6, height: 480.4 })).toEqual({ x: 0, y: 0, width: 641, height: 480 });
  });
});
