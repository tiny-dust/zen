/** browser 域内共享的模块级小工具：内核标签、延时与超时包装。 */

export function kernelLabels(): { chromeVersion: string; electronVersion: string; kernelSource: string } {
  return {
    chromeVersion: process.versions.chrome || "",
    electronVersion: process.versions.electron || "",
    kernelSource: "Electron 内嵌 Chromium，随 Vela 应用 electron-updater 联网更新",
  };
}

/** 合成器只有在视图可见且尺寸非 0 时才有帧可截 */
export function canCaptureSurface(
  visible: boolean,
  bounds: { width: number; height: number } | null,
): boolean {
  return visible && !!bounds && bounds.width > 1 && bounds.height > 1;
}

/**
 * 后台/折叠时给页面一个真实视口。
 * WebContentsView 从 0×0 起步时页面布局也是 0（window.innerWidth=0、canvas 宽 0），
 * 之后即使恢复可见，截图与滚动也会拿到空帧。
 */
export const FALLBACK_SURFACE = { width: 1280, height: 800 } as const;

/** 选取 agent 操作页面时可用的矩形：面板推过真实 bounds 就沿用它，否则用兜底视口 */
export function surfaceBounds(lastGood: { width: number; height: number } | null): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const width = lastGood && lastGood.width > 1 ? lastGood.width : FALLBACK_SURFACE.width;
  const height = lastGood && lastGood.height > 1 ? lastGood.height : FALLBACK_SURFACE.height;
  return { x: 0, y: 0, width: Math.round(width), height: Math.round(height) };
}

/** 截图彻底失败时的可操作提示（底层 viz 错误附在末尾便于排查） */
export function screenshotFailureMessage(detail: string): string {
  return `截图失败：窗口可能被最小化或被其他窗口遮挡。请把 Vela 切到前台、确认浏览器面板已展开后重试${
    detail ? `（原始错误：${detail}）` : ""
  }`;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
