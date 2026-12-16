import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  annotationHitScript,
  ELEMENT_PICK_SCRIPT,
  ELEMENT_PICK_TEARDOWN,
  formatConsoleForPrompt,
  formatExtractForPrompt,
  formatPerformanceForPrompt,
  formatSnapshotForPrompt,
} from "@vela/tools-browser";

import { screenshotCacheDir } from "../cache-ipc";
import { zenCacheRoot } from "../zen-dir";

import type {
  BrowserActionResult,
  BrowserAnnotationFrame,
  BrowserAnnotationHit,
  BrowserAnnotationScroll,
  BrowserConsoleEntry,
  BrowserEvalResult,
  BrowserElementRef,
  BrowserExtractResult,
  BrowserNetworkEntry,
  BrowserPerformanceMetrics,
  BrowserScreenshotResult,
  BrowserSnapshot,
} from "@vela/shared";

import { canCaptureSurface, delay, screenshotFailureMessage, withTimeout } from "./browser-utils";
import { BrowserCdpClient } from "./browser-cdp";

const PICK_WORLD = 1002;

function screenshotDir(): string {
  // 临时截图一律进用户域 ~/.zen/cache/screenshots，不写入应用包/userData
  try {
    return screenshotCacheDir();
  } catch {
    return join(zenCacheRoot(), "screenshots");
  }
}

/** 页面内容与动作：snapshot/extract、click/type/evaluate、截图、性能指标与元素标注。 */
export class BrowserContentApi extends BrowserCdpClient {
  async snapshot(): Promise<BrowserSnapshot> {
    await this.ensureRunning();
    await this.refreshMeta();
    return this.evalPage<BrowserSnapshot>(`(() => {
      const links = Array.from(document.querySelectorAll('a[href]')).slice(0, 80).map((a) => ({
        text: (a.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
        href: a.href,
      }));
      const text = (document.body?.innerText || '').slice(0, 12000);
      const nodes = Array.from(document.querySelectorAll('h1,h2,h3,h4,nav,main,section,button,input,textarea,select,a'))
        .slice(0, 120)
        .map((el) => {
          const tag = el.tagName.toLowerCase();
          const label = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
          return tag + (label ? ': ' + label : '');
        });
      return {
        url: location.href,
        title: document.title,
        text,
        links,
        outline: nodes.join('\\n'),
        a11y: null,
      };
    })()`);
  }

  async extract(): Promise<BrowserExtractResult> {
    await this.ensureRunning();
    await this.refreshMeta();
    return this.evalPage<BrowserExtractResult>(`(() => {
      function sel(el) {
        if (el.id && !/^\\d/.test(el.id)) return '#' + CSS.escape(el.id);
        const testId = el.getAttribute('data-testid');
        if (testId) return '[data-testid="' + testId + '"]';
        const name = el.getAttribute('name');
        if (name) return el.tagName.toLowerCase() + '[name="' + name + '"]';
        return el.tagName.toLowerCase();
      }
      const buttons = Array.from(document.querySelectorAll('button,[role="button"],input[type="submit"]')).slice(0, 40).map((el) => ({
        selector: sel(el),
        text: (el.textContent || el.getAttribute('value') || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
        disabled: Boolean(el.disabled),
      }));
      const inputs = Array.from(document.querySelectorAll('input,textarea,select')).slice(0, 40).map((el) => {
        let label = '';
        const id = el.id;
        if (id) {
          const lab = document.querySelector('label[for="' + CSS.escape(id) + '"]');
          if (lab) label = (lab.textContent || '').trim();
        }
        return {
          selector: sel(el),
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || '',
          name: el.getAttribute('name') || '',
          placeholder: el.getAttribute('placeholder') || '',
          label,
        };
      });
      return {
        url: location.href,
        title: document.title,
        text: (document.body?.innerText || '').slice(0, 12000),
        links: Array.from(document.querySelectorAll('a[href]')).slice(0, 40).map((a) => ({
          text: (a.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
          href: a.href,
        })),
        inputs,
        buttons,
      };
    })()`);
  }

  async click(selector: string): Promise<BrowserActionResult> {
    try {
      await this.ensureRunning();
      const value = await this.evalPage<BrowserActionResult>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, error: 'selector not found' };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.click();
        return { ok: true, url: location.href, title: document.title };
      })()`);
      if (value?.ok) {
        this.setStatus({ url: value.url || this.state.url, title: value.title || this.state.title });
      }
      return value ?? { ok: false, error: "click failed" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "click failed" };
    }
  }

  async type(
    selector: string,
    text: string,
    options?: { submit?: boolean },
  ): Promise<BrowserActionResult> {
    try {
      await this.ensureRunning();
      return await this.evalPage<BrowserActionResult>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, error: 'selector not found' };
        el.focus();
        if ('value' in el) {
          el.value = ${JSON.stringify(text)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          el.textContent = ${JSON.stringify(text)};
        }
        if (${options?.submit ? "true" : "false"}) {
          const form = el.form || el.closest('form');
          if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
          else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        }
        return { ok: true, url: location.href, title: document.title };
      })()`);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "type failed" };
    }
  }

  async console(limit = 50): Promise<{ entries: BrowserConsoleEntry[] }> {
    return { entries: this.consoleBuffer.slice(-limit) };
  }

  async performance(): Promise<BrowserPerformanceMetrics> {
    await this.ensureRunning();
    const metricsResult = await this.sendDebugger<{
      metrics: Array<{ name: string; value: number }>;
    }>("Performance.getMetrics");
    const metrics: Record<string, number> = {};
    for (const item of metricsResult.metrics || []) {
      metrics[item.name] = item.value;
    }

    let navigation: BrowserPerformanceMetrics["navigation"];
    let paint: BrowserPerformanceMetrics["paint"];
    try {
      const value = await this.evalPage<{
        navigation?: BrowserPerformanceMetrics["navigation"];
        paint?: BrowserPerformanceMetrics["paint"];
      }>(`(() => {
        const nav = performance.getEntriesByType('navigation')[0];
        const paints = performance.getEntriesByType('paint');
        const fcp = paints.find((p) => p.name === 'first-contentful-paint');
        const fp = paints.find((p) => p.name === 'first-paint');
        return {
          navigation: nav ? {
            type: nav.type,
            durationMs: nav.duration,
            domContentLoadedMs: nav.domContentLoadedEventEnd,
            loadMs: nav.loadEventEnd,
            transferSize: nav.transferSize,
            encodedBodySize: nav.encodedBodySize,
          } : null,
          paint: {
            firstPaintMs: fp ? fp.startTime : undefined,
            firstContentfulPaintMs: fcp ? fcp.startTime : undefined,
          },
        };
      })()`);
      navigation = value?.navigation ?? undefined;
      paint = value?.paint ?? undefined;
    } catch {
      // optional
    }

    return { metrics, navigation, paint };
  }

  /**
   * 截图前等到「有帧可截」：视图可见、尺寸非 0、主帧不在加载中。
   * 否则 Chromium 合成器会直接回 UnknownVizError（窗口被遮挡/最小化、面板刚打开时最常见）。
   */
  private async waitForPaintingSurface(wc: Electron.WebContents): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      // 用视图自身的可见性判断：withAgentSurface 点亮视图时不会改渲染层的 status
      const visible = this.view?.getVisible() ?? false;
      if (canCaptureSurface(visible, this.view?.getBounds() ?? null) && !wc.isLoadingMainFrame()) {
        return;
      }
      await delay(100);
    }
  }

  /** capturePage 偶发拿不到帧：重试一次，仍失败交给 CDP 兜底 */
  private async capturePagePng(): Promise<Buffer> {
    const wc = this.requireWebContents();
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const image = await withTimeout(wc.capturePage(), 8_000, "截图");
        const png = image.toPNG();
        if (png.length > 0) {
          return png;
        }
        lastError = new Error("截图为空");
      } catch (error) {
        lastError = error;
      }
      await delay(200);
    }
    throw lastError instanceof Error ? lastError : new Error("截图失败");
  }

  /** CDP 兜底：绕过窗口合成表面直接抓取页面，按页面自己的布局尺寸裁剪（隐藏视图不会回 0×0） */
  private async capturePngViaCdp(): Promise<Buffer | null> {
    try {
      const metrics = await this.sendDebugger<{
        cssLayoutViewport?: { clientWidth: number; clientHeight: number };
      }>("Page.getLayoutMetrics");
      const width = Math.round(metrics?.cssLayoutViewport?.clientWidth ?? 0);
      const height = Math.round(metrics?.cssLayoutViewport?.clientHeight ?? 0);
      const result = await this.sendDebugger<{ data?: string }>("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: false,
        ...(width > 1 && height > 1 ? { clip: { x: 0, y: 0, width, height, scale: 1 } } : {}),
      });
      const png = result?.data ? Buffer.from(result.data, "base64") : null;
      return png && png.length > 0 ? png : null;
    } catch {
      return null;
    }
  }

  async screenshot(): Promise<BrowserScreenshotResult> {
    let png: Buffer | null = null;
    let detail = "";
    try {
      await this.ensureRunning();
      const wc = this.requireWebContents();
      // 面板收起/画中画隐藏时临时点亮视图，保证合成器有帧可截；结束后恢复隐藏
      png = await this.withAgentSurface(async () => {
        await this.waitForPaintingSurface(wc);
        return this.capturePagePng();
      });
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    if (!png) {
      png = await this.capturePngViaCdp();
      if (!png) {
        // 把底层 viz 错误换成可操作提示，避免用户只看到 UnknownVizError
        return { ok: false, error: screenshotFailureMessage(detail) };
      }
    }
    try {
      const dir = screenshotDir();
      await mkdir(dir, { recursive: true });
      const path = join(dir, `zen-browser-${Date.now()}.png`);
      await writeFile(path, png);
      return { ok: true, path };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "screenshot failed" };
    }
  }

  async evaluate(expression: string): Promise<BrowserEvalResult> {
    try {
      await this.ensureRunning();
      const value = await this.evalPage<unknown>(expression);
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "evaluate failed" };
    }
  }

  private matchesAnnotationPage(input: { pageId: string; url: string }): boolean {
    const wc = this.view?.webContents;
    return !!wc && !wc.isDestroyed() && String(wc.id) === input.pageId && wc.getURL() === input.url;
  }

  /** 原生视图隐藏时借用离屏合成器，批注帧只在内存中交给宿主。 */
  async annotationFrame(input?: BrowserAnnotationScroll): Promise<BrowserAnnotationFrame> {
    const wc = this.requireWebContents();
    const page = { pageId: String(wc.id), url: wc.getURL() };
    if (input && !this.matchesAnnotationPage(input)) throw new Error("标注页面已切换");
    const delta = input?.scrollY ?? 0;
    if (!Number.isFinite(delta)) throw new Error("无效的滚动距离");
    return this.withAgentSurface(async () => {
      await this.waitForPaintingSurface(wc);
      if (!this.matchesAnnotationPage(page)) throw new Error("标注页面已切换");
      const code = `(() => {
        if (${delta}) {
          if (window.__velaAnnotationFrame?.url !== location.href) return null;
          window.scrollBy({top: ${delta}, behavior: 'instant'});
        }
        return window.__velaAnnotationFrame = {
          url: location.href, scrollX, scrollY, viewportWidth: innerWidth, viewportHeight: innerHeight
        };
      })()`;
      const metrics = await withTimeout(wc.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code }]), 3000, "读取标注视口");
      if (!metrics?.viewportHeight || !metrics.viewportWidth) throw new Error("标注视口不可用");
      // 给合成器一次呈现滚动结果的机会，隐藏页面的 requestAnimationFrame 可能暂停。
      if (delta) await delay(32);
      const png = await this.capturePagePng().catch(() => this.capturePngViaCdp());
      if (!png || !this.matchesAnnotationPage(page)) throw new Error("未能获取当前标注页面");
      return { ...page, image: "data:image/png;base64," + png.toString("base64"),
        scrollY: metrics.scrollY, viewportWidth: metrics.viewportWidth, viewportHeight: metrics.viewportHeight };
    });
  }

  async annotationHit(input: BrowserAnnotationHit): Promise<BrowserElementRef | null> {
    if (!input || !this.matchesAnnotationPage(input) || typeof input.preview !== "boolean") return null;
    const code = annotationHitScript(input.x, input.y, input.preview);
    if (code === "null") return null;
    const wc = this.requireWebContents();
    const ref = await withTimeout(wc.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code }]), 3000, "定位标注元素");
    return this.matchesAnnotationPage(input) ? ref : null;
  }

  private pickGeneration = 0;
  private pickInstalling = false;

  cancelPendingPick(): void {
    if (this.pickInstalling || this.state.picking) void this.stopElementPick();
  }

  async startElementPick(): Promise<{ ok: boolean; error?: string }> {
    const generation = ++this.pickGeneration;
    this.pickInstalling = true;
    try {
      await this.ensureRunning();
      const wc = this.requireWebContents();
      if (generation !== this.pickGeneration) return { ok: false };
      // 安装与等待拆开。调用方可以立即更新工具栏，网页主世界无法调用回调或伪造拾取结果。
      const install = `(() => {
        ${ELEMENT_PICK_TEARDOWN};
        window.__velaTrustedPick = true;
        window.__velaPickResult = new Promise(resolve => { window.velaElementPicked = resolve; });
        return ${ELEMENT_PICK_SCRIPT};
      })()`;
      await withTimeout(wc.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: install }]), 4000, "启动标注");
      if (generation !== this.pickGeneration || wc !== this.view?.webContents) return { ok: false };
      this.setStatus({ picking: true });
      const cancel = () => { if (generation === this.pickGeneration) void this.stopElementPick(); };
      const navigation = ({ isMainFrame }: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
        if (isMainFrame) cancel();
      };
      wc.on("did-start-navigation", navigation);
      const result = wc.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: "window.__velaPickResult" }]);
      void result.then((payload: unknown) => {
        if (generation !== this.pickGeneration || wc !== this.view?.webContents) return;
        this.setStatus({ picking: false });
        if (typeof payload !== "string") return; // Escape
        const ref = JSON.parse(payload) as BrowserElementRef;
        // 仅在用户正在操作这个标签时交回同一窗口内的键盘焦点，不激活后台窗口。
        const host = this.viewState.hostWindow;
        if (host && !host.isDestroyed() && host.isFocused?.() && wc.isFocused?.()) host.webContents.focus();
        for (const listener of this.pickListeners) listener(ref);
      }).catch(cancel).finally(() => wc.removeListener("did-start-navigation", navigation));
      return { ok: true };
    } catch (error) {
      if (generation === this.pickGeneration) await this.stopElementPick();
      return { ok: false, error: error instanceof Error ? error.message : "无法启动标注" };
    } finally {
      if (generation === this.pickGeneration) this.pickInstalling = false;
    }
  }

  async stopElementPick(): Promise<{ ok: boolean }> {
    const generation = ++this.pickGeneration;
    this.pickInstalling = false;
    const wc = this.view?.webContents;
    if (wc && !wc.isDestroyed()) {
      await withTimeout(wc.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: ELEMENT_PICK_TEARDOWN }]), 2000, "停止标注")
        .catch(() => undefined);
    }
    if (generation === this.pickGeneration) this.setStatus({ picking: false });
    return { ok: true };
  }

  async consoleText(limit = 40): Promise<string> {
    const { entries } = await this.console(limit);
    return formatConsoleForPrompt(entries, limit);
  }

  async performanceText(): Promise<string> {
    return formatPerformanceForPrompt(await this.performance());
  }

  async snapshotText(): Promise<string> {
    return formatSnapshotForPrompt(await this.snapshot());
  }

  async extractText(): Promise<string> {
    return formatExtractForPrompt(await this.extract());
  }

  async networkEntries(limit = 30): Promise<BrowserNetworkEntry[]> {
    return this.networkBuffer.slice(-limit);
  }
}
