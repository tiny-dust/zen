import type { BrowserWindow } from "electron";

import type { BrowserHiddenReason, BrowserViewBounds } from "@vela/shared";

/**
 * 每 scope 一份视图意图状态机：谁在要求可见、几何多少、挂哪个窗口，全部收敛到这里。
 * applyBounds 只读这份状态；散落的 wantVisible / dialogSuppress / pipMode / bounds / hostWindow
 * 多份真相是「切工作区后被旧页面点亮」「截图后挂错窗口」的根因。
 */
export type VisibleSource = "panel" | "dialog" | "pip" | "agent-surface" | "recovery";

/**
 * 画中画三态由状态机派生，不再单独存字段：
 * - floating：pipWindow 存在（视图挂在悬浮窗）；
 * - hidden：悬浮窗已关、页面在后台继续跑（pipHidden）；
 * - off：面板内。
 */
export type PipMode = "off" | "floating" | "hidden";

/** 画中画顶栏高度（px），页面视图贴在其下方 */
export const PIP_TOPBAR = 32;
/** 面板矩形不允许盖住窗口 chrome（标题栏/交通灯区） */
const MIN_TOP = 40;

export interface ViewIntent {
  /** 面板/画中画推送的几何（null = 面板收起，保留 lastGoodBounds） */
  bounds: BrowserViewBounds | null;
  /** 谁在要求可见：集合而非布尔，同一来源重复提交幂等，清空才隐藏 */
  visibleSources: Set<VisibleSource>;
  /** 主窗口（由 resolveHostWindow 复核存活） */
  hostWindow: BrowserWindow | null;
  /** 画中画悬浮窗（floating 时存在） */
  pipWindow: BrowserWindow | null;
}

export interface SurfaceSize {
  width: number;
  height: number;
}

export type SurfaceDecision =
  | { show: true; rect: Electron.Rectangle }
  | { show: false; hiddenReason: BrowserHiddenReason };

export interface SurfaceInput {
  bounds: BrowserViewBounds | null;
  visibleSources: ReadonlySet<VisibleSource>;
  pipMode: PipMode;
  hostSize: SurfaceSize | null;
  pipSize: SurfaceSize | null;
}

/** 生效的显示意图：有来源且没有来源要求让位（dialog） */
export function hasVisibleIntent(sources: ReadonlySet<VisibleSource>): boolean {
  return sources.size > 0 && !sources.has("dialog");
}

/**
 * 纯裁决：给定意图与两个窗口的客户区尺寸，算出「显示在哪、矩形多少」或「为什么隐藏」。
 * 画中画悬浮优先（视图此时本来就不在面板里），其次是 dialog 压制，再是宿主窗口。
 */
export function decideSurface(input: SurfaceInput): SurfaceDecision {
  // 悬浮态：视图贴满悬浮窗顶栏下方区域，忽略面板几何与弹窗压制（弹窗在主窗口里）
  if (input.pipMode === "floating") {
    const pip = input.pipSize;
    if (!pip) {
      return { show: false, hiddenReason: "hidden" };
    }
    return {
      show: true,
      rect: {
        x: 0,
        y: PIP_TOPBAR,
        width: Math.max(40, Math.round(pip.width)),
        height: Math.max(40, Math.round(pip.height) - PIP_TOPBAR),
      },
    };
  }
  if (!hasVisibleIntent(input.visibleSources)) {
    return { show: false, hiddenReason: "hidden" };
  }
  if (input.pipMode === "hidden") {
    return { show: false, hiddenReason: "hidden" };
  }
  const b = input.bounds;
  const host = input.hostSize;
  if (!host) {
    return { show: false, hiddenReason: "no-window" };
  }
  if (!b || b.width <= 1 || b.height <= 1) {
    return { show: false, hiddenReason: "hidden" };
  }
  const winW = Math.round(host.width) || 2000;
  const winH = Math.round(host.height) || 1200;
  return {
    show: true,
    rect: {
      // 钳制：不允许盖住窗口 chrome，也不越出合理范围
      x: Math.max(0, Math.min(Math.round(b.x), Math.max(0, winW - 50))),
      y: Math.max(MIN_TOP, Math.min(Math.round(b.y), Math.max(MIN_TOP, winH - 40))),
      width: Math.max(40, Math.min(Math.round(b.width), Math.max(40, winW))),
      height: Math.max(40, Math.min(Math.round(b.height), Math.max(40, winH - MIN_TOP))),
    },
  };
}

/** 状态机本体：只保存意图并提供提交入口，不做窗口/视图副作用 */
export class ViewState {
  private readonly intent: ViewIntent = {
    bounds: null,
    visibleSources: new Set<VisibleSource>(),
    hostWindow: null,
    pipWindow: null,
  };
  /** 最近一次面板推来的有效几何：面板收起后 agent 仍按该尺寸渲染页面 */
  private lastGood: BrowserViewBounds | null = null;
  /** 悬浮窗已关、页面后台运行（floating → hidden） */
  private pipHidden = false;

  get bounds(): BrowserViewBounds | null {
    return this.intent.bounds;
  }

  get lastGoodBounds(): BrowserViewBounds | null {
    return this.lastGood;
  }

  get hostWindow(): BrowserWindow | null {
    return this.intent.hostWindow;
  }

  get pipWindow(): BrowserWindow | null {
    return this.intent.pipWindow;
  }

  get pipMode(): PipMode {
    if (this.intent.pipWindow) {
      return "floating";
    }
    return this.pipHidden ? "hidden" : "off";
  }

  get visibleSources(): ReadonlySet<VisibleSource> {
    return this.intent.visibleSources;
  }

  has(source: VisibleSource): boolean {
    return this.intent.visibleSources.has(source);
  }

  /** 生效的显示意图（dialog 压制时不算） */
  wantsVisible(): boolean {
    return hasVisibleIntent(this.intent.visibleSources);
  }

  setHostWindow(win: BrowserWindow | null): void {
    this.intent.hostWindow = win;
  }

  setBounds(bounds: BrowserViewBounds | null): void {
    if (bounds && bounds.width > 1 && bounds.height > 1) {
      this.lastGood = bounds;
    }
    this.intent.bounds = bounds;
  }

  /**
   * 提交可见意图。同一来源重复提交幂等（Set 语义），只有来源集合清空才隐藏。
   * 面板重新展开时退出「悬浮窗已关」的后台隐藏态：否则视图永远停在隐藏态。
   */
  submitVisible(visible: boolean, source: VisibleSource = "panel"): void {
    if (visible) {
      this.intent.visibleSources.add(source);
      if (source === "panel") {
        this.pipHidden = false;
      }
      return;
    }
    this.intent.visibleSources.delete(source);
  }

  /** 系统弹窗压制：dialog 是「要求视图让位」的来源，恢复后由其余来源重新裁决 */
  setDialogSuppress(on: boolean): void {
    this.submitVisible(on, "dialog");
  }

  enterPip(win: BrowserWindow): void {
    this.intent.pipWindow = win;
    this.pipHidden = false;
    this.intent.visibleSources.add("pip");
    this.intent.visibleSources.delete("dialog");
  }

  exitPip(): void {
    this.intent.pipWindow = null;
    this.pipHidden = false;
    this.intent.visibleSources.delete("pip");
  }

  /** 关闭悬浮窗：页面转入后台运行，面板暂时不接管 */
  hidePip(): void {
    this.intent.pipWindow = null;
    this.pipHidden = true;
    this.intent.visibleSources.delete("pip");
    this.intent.visibleSources.delete("panel");
  }

  /** 视图已销毁：清空所有可见来源与画中画标记 */
  reset(): void {
    this.intent.visibleSources.clear();
    this.intent.pipWindow = null;
    this.pipHidden = false;
  }

  /** 渲染层 reload/崩溃：解除界面绑定（保留页面与几何，等新界面重新 attach） */
  releaseUiBinding(): void {
    this.intent.visibleSources.delete("panel");
    this.intent.visibleSources.delete("recovery");
    this.intent.visibleSources.delete("dialog");
  }
}
