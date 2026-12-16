import { defineStore } from "pinia";
import { computed, ref } from "vue";

/** 常驻导航轨道（nomi 式左侧图标条）：收起会话面板后仍保留 */
export const NAV_RAIL_W = 70;

/** 会话面板自身宽度（不含轨道）：布局只对总宽做钳制，面板尺寸由它反推 */
const PANEL_MIN = 180;
const PANEL_MAX = 420;
/**
 * 左栏总宽 = 导航轨道 + 会话面板：
 * 最小 250（180 面板 + 70 轨道），最宽 490（420 + 70），默认 330（260 + 70）。
 */
const LEFT_MIN = NAV_RAIL_W + PANEL_MIN;
const LEFT_MAX = NAV_RAIL_W + PANEL_MAX;
const LEFT_DEFAULT = NAV_RAIL_W + 260;

/** 右侧工具面板：最小 240，最宽为窗口的 75% */
const RIGHT_MIN = 240;
const RIGHT_MAX_RATIO = 0.75;
/** 默认宽度上限：按窗口 50% 开局时 1440 下右栏占 706px，消息列只剩 420 上下 */
const RIGHT_DEFAULT_MAX = 480;

/** 中央聊天列保底宽度：拖任何一侧都不允许把聊天区压到该值以下 */
const CENTER_MIN = 420;
/** 中央区里的会话信息卡列宽（宽窗且开启时占位，需一并保底） */
const SESSION_COL_W = 350;
/**
 * 信息列最小可用宽度：左 330 + 右 356 + 聊天 560 + 信息列 350 + 手柄 18 = 1614。
 * 旧值 1372 会在 1440 窗口就插进 350px 信息列，把消息列压到 350 上下；留足余量，
 * 不够宽时先隐藏信息卡列，优先保证消息列可读。
 */
export const WIDE_BREAKPOINT = 1644;
/** 两条 Resizable 手柄的宽度预算：可见发丝线 1px，但命中区是 9px（见 ResizableHandle.vue） */
const HANDLE_BUDGET = 18;

/** 底部终端默认 42vh（至多 360px），拖动时给上方工作区留出空间 */
const BOTTOM_MIN = 180;
const BOTTOM_DEFAULT_MAX = 360;
const BOTTOM_MAX_RATIO = 0.7;
const TOP_MIN = 240;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function viewportWidth(): number {
  return typeof window === "undefined" ? 1440 : window.innerWidth;
}

function viewportHeight(): number {
  return typeof window === "undefined" ? 900 : window.innerHeight;
}

function bottomMax(): number {
  const height = viewportHeight();
  return Math.max(0, Math.min(height * BOTTOM_MAX_RATIO, height - TOP_MIN));
}

/** 右侧面板打开时的默认宽度：窗口的 50% 且不超过 480px，并给中央区留足空间 */
function defaultSideWidth(withSession: boolean, left = LEFT_DEFAULT): number {
  const floor = CENTER_MIN + (withSession ? SESSION_COL_W : 0);
  const absoluteMax = Math.max(
    RIGHT_MIN,
    Math.min(
      Math.floor(viewportWidth() * RIGHT_MAX_RATIO),
      viewportWidth() - left - floor - HANDLE_BUDGET,
    ),
  );
  const preferred = Math.min(Math.floor(viewportWidth() / 2), RIGHT_DEFAULT_MAX);
  return clamp(preferred, RIGHT_MIN, absoluteMax);
}

export const useLayoutStore = defineStore("layout", () => {
  const viewportRevision = ref(0);
  const leftWidth = ref(LEFT_DEFAULT);
  // 初始宽度按「窗口是否到信息列断点」算，别无条件按有信息列保底，否则窄窗开局聊天列只剩 246
  const rightWidth = ref(defaultSideWidth(viewportWidth() >= WIDE_BREAKPOINT));
  const bottomHeight = ref(clamp(
    Math.max(BOTTOM_MIN, Math.min(viewportHeight() * 0.42, BOTTOM_DEFAULT_MAX)),
    Math.min(BOTTOM_MIN, bottomMax()),
    bottomMax(),
  ));

  const leftCollapsed = ref(false);
  const rightCollapsed = ref(false);
  /** 终端默认关闭；展开时由调用方按项目路径定位 cwd */
  const bottomCollapsed = ref(true);
  const sessionOpen = ref(true);
  const infoOpen = ref(false);

  /** 中央区保底：聊天列 + 会话信息卡列（宽窗且开启时） */
  function centerFloor(): number {
    viewportRevision.value;
    const withSession = sessionOpen.value && viewportWidth() >= WIDE_BREAKPOINT;
    return CENTER_MIN + (withSession ? SESSION_COL_W : 0);
  }

  /** 左栏上限：自身硬上限 + 给右栏与中央区留足空间 */
  function leftMax(): number {
    const right = rightCollapsed.value ? 0 : rightWidth.value;
    return Math.max(
      LEFT_MIN,
      Math.min(LEFT_MAX, viewportWidth() - right - centerFloor() - HANDLE_BUDGET),
    );
  }

  /** 右栏上限：窗口 75% + 给左栏与中央区留足空间 */
  function rightMax(): number {
    // 收起只隐藏会话面板，导航轨道仍在，不能按 0 计算
    const left = leftCollapsed.value ? NAV_RAIL_W : leftWidth.value;
    return Math.max(
      RIGHT_MIN,
      Math.min(
        Math.floor(viewportWidth() * RIGHT_MAX_RATIO),
        viewportWidth() - left - centerFloor() - HANDLE_BUDGET,
      ),
    );
  }

  function setLeftWidth(value: number) {
    leftWidth.value = clamp(value, LEFT_MIN, leftMax());
  }

  function setRightWidth(value: number) {
    rightWidth.value = clamp(value, RIGHT_MIN, rightMax());
  }

  function setBottomHeight(value: number) {
    const max = bottomMax();
    bottomHeight.value = clamp(value, Math.min(BOTTOM_MIN, max), max);
  }

  /** 窗口尺寸变化后：左右侧栏按比例缩放，终端高度与侧栏一并按新边界钳制 */
  let lastViewportW = typeof window === "undefined" ? 0 : window.innerWidth;

  function syncViewport() {
    // Window dimensions are not reactive; invalidate bounds even if widths stay unchanged.
    viewportRevision.value++;
    const w = viewportWidth();
    const prev = lastViewportW;
    lastViewportW = w;
    if (!rightCollapsed.value && w < (leftCollapsed.value ? NAV_RAIL_W : LEFT_MIN) + centerFloor() + RIGHT_MIN + HANDLE_BUDGET)
      rightCollapsed.value = true;
    // 明显的窗口缩放（含双击最大化）：左右面板宽度按同一比例变化
    if (prev >= 400 && w >= 400 && Math.abs(w - prev) >= 20) {
      const scale = w / prev;
      const nextLeft = Math.round(leftWidth.value * scale);
      const nextRight = Math.round(rightWidth.value * scale);
      // 只按比例放大放得下的情况：否则两边会被逐个钳制，结果反而把左栏压到最小
      const budget = w - centerFloor() - HANDLE_BUDGET;
      const spread = (leftCollapsed.value ? NAV_RAIL_W : nextLeft) +
        (rightCollapsed.value ? 0 : nextRight);
      if (spread <= budget) {
        leftWidth.value = nextLeft;
        rightWidth.value = nextRight;
      }
    }
    setLeftWidth(leftWidth.value);
    setRightWidth(rightWidth.value);
    setBottomHeight(bottomHeight.value);
  }

  function toggleLeft() {
    leftCollapsed.value = !leftCollapsed.value;
    if (!leftCollapsed.value && !rightCollapsed.value && viewportWidth() < LEFT_MIN + centerFloor() + RIGHT_MIN + HANDLE_BUDGET)
      rightCollapsed.value = true;
    setLeftWidth(leftWidth.value);
    setRightWidth(rightWidth.value);
  }

  // 轨迹宽屏是临时布局，离开时恢复用户设置，不写入其它工作区。
  let traceFocus: { width: number; sessionOpen: boolean } | undefined;
  function enterTraceFocus() {
    traceFocus ??= { width: rightWidth.value, sessionOpen: sessionOpen.value };
    sessionOpen.value = false;
    setRightWidth(Math.floor(viewportWidth() * 0.62));
  }
  function exitTraceFocus() {
    if (!traceFocus) return;
    sessionOpen.value = traceFocus.sessionOpen;
    setRightWidth(traceFocus.width);
    traceFocus = undefined;
  }

  /** 恢复工作区右栏时按当前窗口重新约束，不跟随上个工作区的宽度和折叠状态。 */
  function restoreRightPanel(saved?: { width: number; collapsed: boolean; sessionOpen: boolean }) {
    infoOpen.value = false;
    sessionOpen.value = saved?.sessionOpen ?? true;
    rightCollapsed.value = saved?.collapsed ?? false;
    const withSession = sessionOpen.value && viewportWidth() >= WIDE_BREAKPOINT;
    setRightWidth(saved?.width ?? defaultSideWidth(withSession, leftCollapsed.value ? NAV_RAIL_W : leftWidth.value));
    syncViewport();
  }

  function ensureRightOpen() {
    const wasCollapsed = rightCollapsed.value;
    rightCollapsed.value = false;
    if (viewportWidth() < LEFT_MIN + centerFloor() + RIGHT_MIN + HANDLE_BUDGET)
      leftCollapsed.value = true;
    if (wasCollapsed) {
      const withSession = sessionOpen.value && viewportWidth() >= WIDE_BREAKPOINT;
      rightWidth.value = defaultSideWidth(withSession, leftCollapsed.value ? NAV_RAIL_W : leftWidth.value);
    }
    setLeftWidth(leftWidth.value);
    setRightWidth(rightWidth.value);
  }

  function toggleRight() {
    if (rightCollapsed.value) ensureRightOpen();
    else rightCollapsed.value = true;
  }

  function toggleBottom() {
    bottomCollapsed.value = !bottomCollapsed.value;
  }

  function toggleSession() {
    sessionOpen.value = !sessionOpen.value;
    syncViewport();
  }

  function toggleInfo() {
    infoOpen.value = !infoOpen.value;
  }

  /** Splitter 面板的像素约束：与拖拽手柄共用同一套边界，避免两处各算一遍 */
  const leftBounds = computed(() => ({ min: LEFT_MIN, max: leftMax() }));
  /** 会话面板自身宽度：为 0 表示面板收起（只剩导航轨道） */
  const panelWidth = computed(() =>
    leftCollapsed.value
      ? 0
      : clamp(leftWidth.value - NAV_RAIL_W, PANEL_MIN, Math.max(PANEL_MIN, leftMax() - NAV_RAIL_W)),
  );
  const rightBounds = computed(() => ({ min: RIGHT_MIN, max: rightMax() }));
  const bottomBounds = computed(() => {
    viewportRevision.value;
    return { min: Math.min(BOTTOM_MIN, bottomMax()), max: bottomMax() };
  });

  return {
    leftWidth,
    rightWidth,
    bottomHeight,
    leftBounds,
    rightBounds,
    bottomBounds,
    leftCollapsed,
    rightCollapsed,
    bottomCollapsed,
    sessionOpen,
    infoOpen,
    NAV_RAIL_W,
    panelWidth,
    panelMin: PANEL_MIN,
    panelMax: PANEL_MAX,
    setLeftWidth,
    setRightWidth,
    setBottomHeight,
    syncViewport,
    toggleLeft,
    toggleRight,
    ensureRightOpen,
    restoreRightPanel,
    enterTraceFocus,
    exitTraceFocus,
    toggleBottom,
    toggleSession,
    toggleInfo,
  };
});
