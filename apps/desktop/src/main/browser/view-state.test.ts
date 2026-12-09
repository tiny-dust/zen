import { describe, expect, it } from "vitest";

import { decideSurface, PIP_TOPBAR, ViewState } from "./view-state";

const HOST = { width: 1440, height: 900 };
const PANEL = { x: 10, y: 60, width: 800, height: 600 };

function decide(
  state: ViewState,
  hostSize: { width: number; height: number } | null = HOST,
  pipSize: { width: number; height: number } | null = null,
) {
  return decideSurface({
    bounds: state.bounds,
    visibleSources: state.visibleSources,
    pipMode: state.pipMode,
    hostSize,
    pipSize,
  });
}

describe("视图意图状态机：可见来源集合", () => {
  it("同一来源重复提交幂等，撤销一次即可隐藏", () => {
    const state = new ViewState();
    state.setBounds(PANEL);

    state.submitVisible(true, "panel");
    state.submitVisible(true, "panel");
    expect(state.visibleSources.size).toBe(1);
    expect(decide(state)).toMatchObject({ show: true });

    state.submitVisible(false, "panel");
    expect(decide(state)).toMatchObject({ show: false, hiddenReason: "hidden" });
  });

  it("多来源叠加：panel + dialog 时让位，dialog 撤销后回到可见", () => {
    const state = new ViewState();
    state.setBounds(PANEL);
    state.submitVisible(true, "panel");
    expect(decide(state)).toMatchObject({ show: true });

    state.setDialogSuppress(true);
    expect(decide(state)).toMatchObject({ show: false, hiddenReason: "hidden" });

    state.setDialogSuppress(false);
    expect(decide(state)).toMatchObject({ show: true });
  });

  it("panel 本来没要求可见：dialog 加上又撤销后仍然隐藏", () => {
    const state = new ViewState();
    state.setBounds(PANEL);

    state.setDialogSuppress(true);
    state.setDialogSuppress(false);

    expect(state.visibleSources.size).toBe(0);
    expect(decide(state)).toMatchObject({ show: false, hiddenReason: "hidden" });
  });

  it("agent-surface 叠加在 panel 上：撤掉 agent-surface 不影响面板可见", () => {
    const state = new ViewState();
    state.setBounds(PANEL);
    state.submitVisible(true, "panel");
    state.submitVisible(true, "agent-surface");
    expect(state.visibleSources.size).toBe(2);

    state.submitVisible(false, "agent-surface");
    expect(decide(state)).toMatchObject({ show: true });
  });

  it("没有任何可见来源时即使有几何也不显示", () => {
    const state = new ViewState();
    state.setBounds(PANEL);
    expect(state.wantsVisible()).toBe(false);
    expect(decide(state)).toMatchObject({ show: false, hiddenReason: "hidden" });
  });
});

describe("视图意图状态机：宿主与画中画", () => {
  it("没有宿主窗口：如实报 no-window，不显示", () => {
    const state = new ViewState();
    state.setBounds(PANEL);
    state.submitVisible(true, "panel");
    expect(decide(state, null)).toMatchObject({ show: false, hiddenReason: "no-window" });
  });

  it("画中画悬浮优先：忽略面板几何与弹窗压制", () => {
    const state = new ViewState();
    state.setBounds(PANEL);
    state.submitVisible(true, "panel");
    state.setDialogSuppress(true);
    state.enterPip({} as Electron.BrowserWindow);

    expect(state.pipMode).toBe("floating");
    const decision = decide(state, HOST, { width: 480, height: 320 });
    expect(decision).toMatchObject({ show: true });
    if (decision.show) {
      expect(decision.rect).toEqual({ x: 0, y: PIP_TOPBAR, width: 480, height: 320 - PIP_TOPBAR });
    }
  });

  it("关闭悬浮窗：进入 hidden 态，面板重新提交可见时退出 hidden", () => {
    const state = new ViewState();
    state.enterPip({} as Electron.BrowserWindow);
    state.hidePip();
    expect(state.pipMode).toBe("hidden");
    expect(decide(state)).toMatchObject({ show: false, hiddenReason: "hidden" });

    state.setBounds(PANEL);
    state.submitVisible(true, "panel");
    expect(state.pipMode).toBe("off");
    expect(decide(state)).toMatchObject({ show: true });
  });

  it("releaseUiBinding 只解除界面来源，保留画中画与几何", () => {
    const state = new ViewState();
    state.setBounds(PANEL);
    state.submitVisible(true, "panel");
    state.enterPip({} as Electron.BrowserWindow);

    state.releaseUiBinding();
    expect(state.has("panel")).toBe(false);
    expect(state.pipMode).toBe("floating");
    expect(state.bounds).toEqual(PANEL);
  });
});

describe("decideSurface 矩形钳制", () => {
  it("y 不小于 40，宽高按窗口钳制", () => {
    const state = new ViewState();
    state.setBounds({ x: -20, y: 0, width: 5000, height: 5000 });
    state.submitVisible(true, "panel");
    const decision = decide(state);
    expect(decision.show).toBe(true);
    if (decision.show) {
      expect(decision.rect).toEqual({ x: 0, y: 40, width: 1440, height: 860 });
    }
  });

  it("几何退化（≤1px）视为没有有效矩形", () => {
    const state = new ViewState();
    state.setBounds({ x: 0, y: 60, width: 1, height: 600 });
    state.submitVisible(true, "panel");
    expect(state.lastGoodBounds).toBeNull();
    expect(decide(state)).toMatchObject({ show: false, hiddenReason: "hidden" });
  });
});
