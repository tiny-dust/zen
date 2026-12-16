export type BrowserRunState = "stopped" | "starting" | "running" | "error";

/** 面板内嵌 WebContentsView 的布局矩形（相对窗口客户区） */
export interface BrowserViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 画中画悬浮窗几何（跨启动记住位置与大小，存 ~/.zen/config.json） */
export interface BrowserPipBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 内嵌浏览器设置：UA 与视口缩放，持久化在 ~/.zen/config.json 的 browser 字段 */
export interface BrowserSettings {
  /** 自定义 User-Agent；空串表示用默认 UA */
  userAgent: string;
  /** 页面缩放百分比（50–300），100 即不缩放；作用于 webContents zoom，不改变视图 bounds */
  zoomPercent: number;
  /** 精确匹配 HTTPS 站点时自动填充单条已存凭据；多条仍需用户选择。 */
  autoFillPasswords: boolean;
  /** 画中画悬浮窗上次的位置与大小 */
  pipBounds: BrowserPipBounds | null;
}

export const DEFAULT_BROWSER_SETTINGS: BrowserSettings = {
  userAgent: "",
  zoomPercent: 100,
  autoFillPasswords: true,
  pipBounds: null,
};

/**
 * 面板里看不到页面的原因（诊断用）。判断不了时给 null，不猜：
 * - no-window：没有可挂载的宿主窗口；
 * - detached：视图没挂在窗口 contentView 上；
 * - hidden：挂在窗口上但被隐藏（面板收起/未推几何/系统弹窗压制）；
 * - pip-moved：页面在画中画悬浮窗里，面板里当然看不到；
 * - crashed：渲染进程已崩溃，页面销毁；
 * - other-workspace：页面在另一个工作区（非当前活动 scope）。
 */
export type BrowserHiddenReason =
  | "no-window"
  | "detached"
  | "hidden"
  | "pip-moved"
  | "crashed"
  | "other-workspace";

export interface BrowserStatus {
  /** 工作区内独立的原生标签。尚未导航的标签也有稳定 id，旧主进程可省略。 */
  activeTabId?: string;
  tabs?: Array<{ id: string; title: string; url: string }>;
  state: BrowserRunState;
  /** 内嵌 Chromium 版本（Electron 自带，随 Zen 应用更新） */
  chromeVersion: string;
  electronVersion: string;
  /** 内核更新通道说明 */
  kernelSource: string;
  /** WebContents id（未创建时为 null） */
  pageId: number | null;
  url: string;
  title: string;
  picking: boolean;
  /** 视图是否贴合面板显示 */
  visible: boolean;
  /** 页面当前在画中画悬浮窗中展示 */
  pip: boolean;
  /** 画中画已关闭但页面仍在后台运行（面板暂时不接管视图） */
  pipHidden: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
  /**
   * 诊断字段（主进程一律填；旧渲染层可忽略，故标 optional）：
   * 页面是否存活 —— 有活动 WebContents 且渲染进程未崩溃。
   * 「state=running」只代表导航可用，不代表页面可见，判断可见请用 attached/hiddenReason。
   */
  pageAlive?: boolean;
  /** 诊断字段：视图是否真的挂到当前窗口且自身可见。没有证据时为 false，不谎报已挂载 */
  attached?: boolean;
  /** 诊断字段：面板里看不到页面的原因；看得见或判断不了时为 null */
  hiddenReason?: BrowserHiddenReason | null;
  /** 诊断字段：主进程当前活动工作区 scope，供 UI 与渲染层 scope 对比（不一致会导致页面开在别处） */
  activeScope?: string;
}

export interface BrowserHistoryItem {
  url: string;
  title: string;
  visitedAt: number;
}

export interface BrowserAnnotationScroll {
  pageId: string;
  url: string;
  /** CSS 像素增量。 */
  scrollY?: number;
}

export interface BrowserAnnotationFrame {
  pageId: string;
  url: string;
  image: string;
  /** 当前页面绝对滚动量与视口尺寸，单位均为 CSS 像素。 */
  scrollY: number;
  viewportHeight: number;
  viewportWidth: number;
}

export interface BrowserAnnotationHit {
  pageId: string;
  url: string;
  /** 坐标与返回的 rect 均按视口归一化，预览时仅提供 rect。 */
  x: number;
  y: number;
  preview: boolean;
}

export interface BrowserElementRef {
  /** 同一次点击与异步源码回填的关联键，由主进程分配。 */
  pickId?: string;
  selector: string;
  selectorCandidates: string[];
  tag: string;
  id: string;
  className: string;
  text: string;
  name: string;
  type: string;
  placeholder: string;
  ariaLabel: string;
  role: string;
  href: string;
  rect: { x: number; y: number; width: number; height: number };
  pageUrl: string;
  pageTitle: string;
  /** 拾取时的前端路由（pathname+hash），切页后 Agent 可导航回原页面再定位 */
  route?: string;
  /** DOM 祖先链（如 body > div.app > main > button.btn.primary），selector 失效时的定位兜底 */
  domPath?: string;
  /** 源码定位线索：元素及祖先的 id / data-testid / 类名（已过滤通用工具类），供工作区文件检索 */
  sourceHints?: string[];
  /** 命中的工作区源码文件（相对工作区根的路径），供 Agent / 用户直接定位开发文件 */
  sourceFiles?: string[];
}

export interface BrowserConsoleEntry {
  level: string;
  text: string;
  url?: string;
  line?: number;
  ts: number;
}

export interface BrowserNetworkEntry {
  method: string;
  url: string;
  status: number;
  mimeType?: string;
  durationMs?: number;
  failed?: boolean;
  errorText?: string;
}

export interface BrowserPerformanceMetrics {
  metrics: Record<string, number>;
  navigation?: {
    type: string;
    durationMs: number;
    domContentLoadedMs: number;
    loadMs: number;
    transferSize?: number;
    encodedBodySize?: number;
  };
  paint?: {
    firstPaintMs?: number;
    firstContentfulPaintMs?: number;
  };
}

export interface BrowserSnapshotNode {
  role: string;
  name: string;
  selector?: string;
  value?: string;
  children?: BrowserSnapshotNode[];
}

export interface BrowserSnapshot {
  url: string;
  title: string;
  text: string;
  links: Array<{ text: string; href: string }>;
  a11y: BrowserSnapshotNode | null;
  outline: string;
}

export interface BrowserExtractResult {
  url: string;
  title: string;
  text: string;
  links: Array<{ text: string; href: string }>;
  inputs: Array<{
    selector: string;
    tag: string;
    type: string;
    name: string;
    placeholder: string;
    label: string;
  }>;
  buttons: Array<{ selector: string; text: string; disabled: boolean }>;
}

export interface BrowserOpenResult {
  ok: boolean;
  url: string;
  title: string;
  error?: string;
  cancelled?: boolean;
  download?: boolean;
}

export interface BrowserActionResult {
  ok: boolean;
  error?: string;
  url?: string;
  title?: string;
}

export interface BrowserScreenshotResult {
  ok: boolean;
  path?: string;
  error?: string;
}

export interface BrowserEvalResult {
  ok: boolean;
  value?: unknown;
  error?: string;
}

export interface BrowserAgentBridge {
  status(): Promise<BrowserStatus>;
  ensureRunning(): Promise<BrowserStatus>;
  open(url: string): Promise<BrowserOpenResult>;
  snapshot(): Promise<BrowserSnapshot>;
  extract(): Promise<BrowserExtractResult>;
  click(selector: string): Promise<BrowserActionResult>;
  type(
    selector: string,
    text: string,
    options?: { submit?: boolean },
  ): Promise<BrowserActionResult>;
  console(limit?: number): Promise<{ entries: BrowserConsoleEntry[] }>;
  performance(): Promise<BrowserPerformanceMetrics>;
  screenshot(): Promise<BrowserScreenshotResult>;
  evaluate(expression: string): Promise<BrowserEvalResult>;
}

/** 可导入数据的系统浏览器（按本机实际存在的 Profile 探测，未安装不出现） */
export type BrowserImportSourceId = "chrome" | "edge" | "brave" | "firefox" | "safari";

export interface BrowserImportSource {
  id: BrowserImportSourceId;
  name: string;
  /** 本机存在书签数据文件 */
  bookmarks: boolean;
  /** 本机存在历史记录数据文件 */
  history: boolean;
  /** 当前设备可尝试直接读取此浏览器保存的密码。 */
  passwords?: boolean;
}

/** 导入的书签条目（渲染层按工作区存本地，行为同浏览历史） */
export interface ImportedBookmark {
  title: string;
  url: string;
}

export interface BrowserBookmarkItem {
  title: string;
  url: string;
  /** 导入/收藏时间 */
  createdAt: number;
}

/** 已保存的密码条目：不含明文，明文按需单独取 */
export interface StoredPasswordEntry {
  id: string;
  /** 站点 origin（协议 + 主机 + 端口） */
  origin: string;
  /** 显示名（导入 CSV 的 name，缺省为主机名） */
  title: string;
  username: string;
  createdAt: number;
}

/** 密码导入结果（浏览器数据文件或用户选择的 CSV） */
export interface PasswordImportResult {
  ok: boolean;
  imported?: number;
  skipped?: number;
  canceled?: boolean;
  error?: string;
}
