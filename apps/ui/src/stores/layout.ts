import { defineStore } from "pinia";
import { computed, ref } from "vue";

/** 同一份尺寸预算用于初始布局、拖动和键盘调整。环境页签与文件等工具共享右栏。 */
export const NAV_RAIL_W = 54;
const PANEL_MIN = 180;
const PANEL_MAX = 420;
const LEFT_MIN = NAV_RAIL_W + PANEL_MIN;
const LEFT_MAX = NAV_RAIL_W + PANEL_MAX;
const LEFT_DEFAULT = NAV_RAIL_W + 248;
const RIGHT_MIN = 240;
const RIGHT_MAX_RATIO = 0.75;
const RIGHT_DEFAULT = 360;
const CENTER_MIN = 420;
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

function defaultSideWidth(): number {
  return clamp(viewportWidth() - LEFT_DEFAULT - CENTER_MIN - HANDLE_BUDGET, RIGHT_MIN, RIGHT_DEFAULT);
}

export const useLayoutStore = defineStore("layout", () => {
  const viewportRevision = ref(0);
  const leftWidth = ref(LEFT_DEFAULT);
  const rightWidth = ref(defaultSideWidth());
  const bottomHeight = ref(clamp(
    Math.max(BOTTOM_MIN, Math.min(viewportHeight() * 0.42, BOTTOM_DEFAULT_MAX)),
    Math.min(BOTTOM_MIN, bottomMax()),
    bottomMax(),
  ));

  const leftCollapsed = ref(false);
  const rightCollapsed = ref(false);
  /** 终端默认关闭；展开时由调用方按项目路径定位 cwd */
  const bottomCollapsed = ref(true);
  const infoOpen = ref(false);

  /** 左栏上限：自身硬上限 + 给右栏与中央区留足空间 */
  function leftMax(): number {
    viewportRevision.value;
    const right = rightCollapsed.value ? 0 : rightWidth.value;
    return Math.max(
      LEFT_MIN,
      Math.min(LEFT_MAX, viewportWidth() - right - CENTER_MIN - HANDLE_BUDGET),
    );
  }

  /** 右栏上限：窗口 75% + 给左栏与中央区留足空间 */
  function rightMax(): number {
    viewportRevision.value;
    // 收起只隐藏会话面板，导航轨道仍在，不能按 0 计算
    const left = leftCollapsed.value ? NAV_RAIL_W : leftWidth.value;
    return Math.max(
      RIGHT_MIN,
      Math.min(
        Math.floor(viewportWidth() * RIGHT_MAX_RATIO),
        viewportWidth() - left - CENTER_MIN - HANDLE_BUDGET,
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

  let toolsAutoHidden = false;
  function syncViewport() {
    // Window dimensions are not reactive; invalidate bounds even if widths stay unchanged.
    viewportRevision.value++;
    const w = viewportWidth();
    const prev = lastViewportW;
    lastViewportW = w;
    const fits = w >= (leftCollapsed.value ? NAV_RAIL_W : LEFT_MIN) + CENTER_MIN + RIGHT_MIN + HANDLE_BUDGET;
    if (!fits && !rightCollapsed.value) {
      rightCollapsed.value = true;
      toolsAutoHidden = true;
    } else if (fits && toolsAutoHidden) {
      rightCollapsed.value = false;
      toolsAutoHidden = false;
    }
    // 明显的窗口缩放（含双击最大化）：左右面板宽度按同一比例变化
    if (prev >= 400 && w >= 400 && Math.abs(w - prev) >= 20) {
      const scale = w / prev;
      const nextLeft = Math.round(leftWidth.value * scale);
      const nextRight = Math.round(rightWidth.value * scale);
      // 只按比例放大放得下的情况：否则两边会被逐个钳制，结果反而把左栏压到最小
      const budget = w - CENTER_MIN - HANDLE_BUDGET;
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
    toolsAutoHidden = false;
    leftCollapsed.value = !leftCollapsed.value;
    if (!leftCollapsed.value && !rightCollapsed.value && viewportWidth() < LEFT_MIN + CENTER_MIN + RIGHT_MIN + HANDLE_BUDGET)
      rightCollapsed.value = true;
    setLeftWidth(leftWidth.value);
    setRightWidth(rightWidth.value);
  }

  function ensureRightOpen() {
    toolsAutoHidden = false;
    rightCollapsed.value = false;
    if (viewportWidth() < LEFT_MIN + CENTER_MIN + RIGHT_MIN + HANDLE_BUDGET)
      leftCollapsed.value = true;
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
    toggleBottom,
    toggleInfo,
  };
});
