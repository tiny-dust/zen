import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";

import { NAV_RAIL_W, useLayoutStore } from "@/stores/layout";

function setViewport(width: number, height = 900) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: height,
  });
}

beforeEach(() => {
  setViewport(1440);
  setActivePinia(createPinia());
});

describe("useLayoutStore 宽度边界", () => {
  it("默认左栏 302（54 轨道 + 248 面板），工具栏宽 360，中央区自适应", () => {
    const store = useLayoutStore();
    expect(store.leftWidth).toBe(302);
    expect(store.panelWidth).toBe(248);
    expect(store.rightWidth).toBe(360);
  });

  it("setLeftWidth 钳制在 [234, 为右栏/中央留足空间的上限]", () => {
    const store = useLayoutStore();
    store.setLeftWidth(50);
    expect(store.leftWidth).toBe(234);
    store.setLeftWidth(1000);
    expect(store.leftWidth).toBe(474); // 左栏硬上限 474（1440-360-420-2 仍有余量）
    store.setLeftWidth(260);
    expect(store.leftWidth).toBe(260);
  });

  it("右栏收起后左栏上限放开到 474", () => {
    const store = useLayoutStore();
    store.toggleRight();
    store.setLeftWidth(400);
    expect(store.leftWidth).toBe(400);
  });

  it("setRightWidth 钳制在 [240, 上限]", () => {
    const store = useLayoutStore();
    store.setRightWidth(10);
    expect(store.rightWidth).toBe(240);
    store.setRightWidth(1000);
    expect(store.rightWidth).toBe(700); // 上限：1440-302-420-18
  });

  it("浮动查看环境不占用聊天栏", () => {
    const store = useLayoutStore();
    store.toggleInfo();
    store.setRightWidth(600);
    expect(store.rightWidth).toBe(600);
  });

  it("窄窗口（<1100）不计会话卡列宽", () => {
    setViewport(1000);
    setActivePinia(createPinia());
    const store = useLayoutStore();
    expect(store.rightWidth).toBe(260);
    store.setLeftWidth(400);
    // 中央保底 420 + 右栏 260：1000-260-420-18=302
    expect(store.leftWidth).toBe(302);
  });
});

describe("useLayoutStore 底部终端高度", () => {
  it("默认高度沿用 42vh 且至多 360px，终端默认关闭", () => {
    const store = useLayoutStore();
    expect(store.bottomCollapsed).toBe(true);
    expect(store.bottomHeight).toBe(360);
    setViewport(1440, 600);
    setActivePinia(createPinia());
    expect(useLayoutStore().bottomHeight).toBe(252);
  });

  it("拖拽高度限制在 180px 和为上方保留空间的上限之间", () => {
    const store = useLayoutStore();
    store.setBottomHeight(100);
    expect(store.bottomHeight).toBe(180);
    store.setBottomHeight(1000);
    expect(store.bottomHeight).toBe(630); // 900px 窗口：70% 比保留 240px 更严格
    store.setBottomHeight(320);
    expect(store.bottomHeight).toBe(320);
  });

  it("窗口缩小时钳制；极矮窗口优先给上方留空间", () => {
    const store = useLayoutStore();
    store.setBottomHeight(630);
    setViewport(1440, 500);
    store.syncViewport();
    expect(store.bottomHeight).toBe(260);
    setViewport(1440, 350);
    store.syncViewport();
    expect(store.bottomHeight).toBe(110);
    store.setBottomHeight(1);
    expect(store.bottomHeight).toBe(110);
  });

  it("收起后再次展开保留拖拽高度", () => {
    const store = useLayoutStore();
    store.setBottomHeight(420);
    store.toggleBottom();
    store.toggleBottom();
    expect(store.bottomHeight).toBe(420);
  });
});

describe("useLayoutStore 开关", () => {
  it("reclaims tools width after reopening the sidebar beside a maximized tools panel", () => {
    const store = useLayoutStore();
    store.toggleLeft();
    store.setRightWidth(1000);
    expect(store.rightWidth).toBe(948);
    store.toggleLeft();
    expect(1440 - store.leftWidth - store.rightWidth - 18).toBeGreaterThanOrEqual(420);
  });

  it("toggle 翻转各面板状态", () => {
    const store = useLayoutStore();
    expect(store.bottomCollapsed).toBe(true);
    store.toggleLeft();
    expect(store.leftCollapsed).toBe(true);
    store.toggleRight();
    expect(store.rightCollapsed).toBe(true);
    store.toggleBottom();
    expect(store.bottomCollapsed).toBe(false);
    store.toggleInfo();
    expect(store.infoOpen).toBe(true);
  });

  it("重新展开右栏保留用户调整过的宽度", () => {
    const store = useLayoutStore();
    store.setRightWidth(240);
    store.toggleRight();
    expect(store.rightCollapsed).toBe(true);
    store.toggleRight();
    expect(store.rightCollapsed).toBe(false);
    expect(store.rightWidth).toBe(240);
  });
});

describe("useLayoutStore syncViewport", () => {
  it("refreshes computed bounds even when a small resize does not change panel sizes", () => {
    const store = useLayoutStore();
    expect(store.rightBounds.max).toBe(700);
    setViewport(1450);
    store.syncViewport();
    expect(store.leftWidth).toBe(302);
    expect(store.rightWidth).toBe(360);
    expect(store.rightBounds.max).toBe(710);
  });

  it("keeps the chat readable at the native minimum width and can open tools by yielding the sidebar", () => {
    const store = useLayoutStore();
    setViewport(880, 600);
    store.syncViewport();
    expect(store.rightCollapsed).toBe(true);
    expect(880 - store.leftWidth).toBeGreaterThanOrEqual(420);
    store.toggleRight();
    expect(store.rightCollapsed).toBe(false);
    expect(store.leftCollapsed).toBe(true);
    expect(880 - NAV_RAIL_W - store.rightWidth - 18).toBeGreaterThanOrEqual(420);
    store.toggleLeft();
    expect(store.leftCollapsed).toBe(false);
    expect(store.rightCollapsed).toBe(true);
  });

  it("明显缩放（≥20px）按比例同步缩放并钳制", () => {
    const store = useLayoutStore();
    setViewport(1640);
    store.syncViewport();
    // scale = 1640/1440 ≈ 1.1389 → 302→344、360→410，均在新边界内
    expect(store.leftWidth).toBe(344);
    expect(store.rightWidth).toBe(410);
  });

  it("微小变化只钳制不缩放", () => {
    const store = useLayoutStore();
    setViewport(1450);
    store.syncViewport();
    expect(store.leftWidth).toBe(302);
    expect(store.rightWidth).toBe(360);
  });

  it("新宽度低于 400 不缩放，但按新边界钳制", () => {
    const store = useLayoutStore();
    setViewport(200);
    store.syncViewport();
    // 左栏上限退化为最小 234（54 轨道 + 180 面板）
    expect(store.leftWidth).toBe(234);
    expect(store.rightWidth).toBeGreaterThanOrEqual(240);
  });

  it("旧宽度低于 400（首次校准）不缩放", () => {
    setViewport(300);
    setActivePinia(createPinia());
    const store = useLayoutStore();
    // init：rightWidth 兜底钳到 240
    expect(store.rightWidth).toBe(240);
    setViewport(950);
    store.syncViewport();
    // 无比例放大（prev<400）：302/240 只按新边界钳制（950-240-420-18=272）
    expect(store.leftWidth).toBe(272);
    expect(store.rightWidth).toBe(240);
  });
});

describe("常驻导航轨道与工具栏预算", () => {
  it("收起会话面板后，右栏上限仍把轨道算作已占用", () => {
    const store = useLayoutStore();
    store.toggleLeft();
    expect(store.leftCollapsed).toBe(true);
    store.setRightWidth(1000);
    // 1440 - 54（轨道）- 420（中央保底）- 18（手柄）
    expect(store.rightWidth).toBe(948);
  });

  it("宽窗和窄窗都只分配四栏宽度", () => {
    setViewport(1300);
    setActivePinia(createPinia());
    const narrow = useLayoutStore();
    narrow.setRightWidth(1000);
    // 1300 - 302（左）- 420（聊天）- 18，且未超窗口 75%
    expect(narrow.rightWidth).toBe(560);

    setViewport(1700);
    setActivePinia(createPinia());
    const wide = useLayoutStore();
    wide.setRightWidth(1000);
    // 1700 - 302 - 420 - 18
    expect(wide.rightWidth).toBe(960);
  });

  it("恢复窗宽只复原自动收起的工具栏", () => {
    const store = useLayoutStore();
    setViewport(880);
    store.syncViewport();
    expect(store.rightCollapsed).toBe(true);
    setViewport(1440);
    store.syncViewport();
    expect(store.rightCollapsed).toBe(false);
    store.toggleRight();
    setViewport(880);
    store.syncViewport();
    setViewport(1440);
    store.syncViewport();
    expect(store.rightCollapsed).toBe(true);
  });
});
