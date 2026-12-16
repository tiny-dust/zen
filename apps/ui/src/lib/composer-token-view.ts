// ComposerEditor 的 token/装饰 DOM 构建：按分段把源文本装饰成节点。
// 通过 createTokenView 工厂创建，每个编辑器实例持有一份独立的 token 视图状态
// （已挂载的 Vue 子视图容器、悬浮明细 tooltip），随实例销毁。

import { h, render as renderVue } from "vue";
import type { AppContext, VNode } from "vue";
import { IconWorld as Globe, IconSparkles as Sparkles, IconTool as Wrench } from "@tabler/icons-vue";

import ReferenceIcon from "@/components/chat/ReferenceIcon.vue";
import FileTag from "@/components/files/FileTag.vue";
import { Tag } from "@/components/ui/tag";
import { formatElementDetail } from "@/lib/browser-element";
import { openAppLink } from "@/lib/open-link";
import { shortcutKeyLabel } from "@/lib/shortcut-display";
import { i18n } from "@/locales";

import type { ComposerAttachment } from "@/stores/chat-types";
import type { ComposerElementMark } from "@/lib/browser-element";
import type { Segment } from "@/lib/composer-segments";

/** 工厂依赖：token 悬浮时回报引用 id（attachmentId 或元素 id），离开回报 null；getter 供渲染时反查 */
export interface TokenViewHost {
  appContext?: AppContext;
  onTokenHover: (id: string | null) => void;
  attachments: () => ComposerAttachment[];
  elements: () => ComposerElementMark[] | undefined;
}

export interface TokenView {
  /** 按分段构建装饰节点 */
  renderSegments: (segments: Segment[]) => Node[];
  /** 卸载所有已挂载的 Vue 子视图（重渲染前 / 组件销毁时调用） */
  unmountTokenViews: () => void;
  /** 隐藏并移除悬浮明细 tooltip（组件销毁时调用） */
  disposeTooltip: () => void;
}

export function createTokenView(host: TokenViewHost): TokenView {
  const vueContainers: HTMLElement[] = [];

  function mountTokenView(node: VNode, container: HTMLElement): void {
    // 子视图沿用编辑器插件上下文，文件菜单等延迟子组件仍可使用 i18n。
    node.appContext = host.appContext ?? null;
    renderVue(node, container);
    vueContainers.push(container);
  }

  function unmountTokenViews(): void {
    for (const container of vueContainers) {
      renderVue(null, container);
    }
    vueContainers.length = 0;
  }

  // ---------- 节点构建（手动建节点，scoped 样式命中不了，用 composer- 前缀全局类） ----------

  function el(tag: string, className: string, text?: string): HTMLElement {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  /** 仅替换显示层；隐藏前缀及原子节点继续由编辑器维护。 */
  function renderTag(icon: VNode, name: string, displayLabel?: string): HTMLElement {
    const container = el("span", "composer-token-view");
    mountTokenView(h(Tag, { size: "compact", variant: "outline", class: "composer-token-tag" }, {
      icon: () => icon,
      default: () => h("span", {
        class: "composer-token-name",
        ...(displayLabel ? { "data-display-label": displayLabel } : {}),
      }, name),
    }), container);
    return container;
  }

  function renderBold(text: string): HTMLElement {
    const wrapper = el("span", "composer-md-bold");
    wrapper.append(
      el("span", "composer-md-mark", "**"),
      el("span", "composer-md-bold-text", text.slice(2, -2)),
      el("span", "composer-md-mark", "**"),
    );
    return wrapper;
  }

  function renderLink(text: string): HTMLElement {
    const match = /^\[([^\]]+)\]\(([^()]*)\)$/.exec(text);
    if (!match || !match[1]) {
      return el("span", "composer-md-link-label", text);
    }
    const wrapper = el("span", "composer-md-link");
    wrapper.append(
      el("span", "composer-md-mark", "["),
      el("span", "composer-md-link-label", match[1]),
      el("span", "composer-md-mark", "]("),
      el("span", "composer-md-url", match[2] ?? ""),
      el("span", "composer-md-mark", ")"),
    );
    return wrapper;
  }

  /** 页面元素 tag：与技能同构 —— 地球 icon + 名称；源文本保留 `$el:名称` 供 Agent 展开 */
  function renderElementToken(mark: ComposerElementMark): HTMLElement {
    const token = el("span", "composer-token composer-token-skill composer-token-element");
    token.contentEditable = "false";
    token.dataset.elementId = mark.id;
    token.setAttribute("aria-label", i18n.global.t("app.composer.elementTokenAria", { label: mark.label }));
    token.setAttribute("role", "button");
    token.tabIndex = -1;
    // 标签可能与引用 ID 不同，DOM 必须保留原始 token，避免显示名称污染发送文本。
    const labelIsSource = mark.token.endsWith(mark.label);
    token.append(
      el("span", "composer-token-prefix", labelIsSource ? mark.token.slice(0, -mark.label.length) : mark.token),
      renderTag(h(Globe, { "aria-hidden": "true" }), labelIsSource ? mark.label : "", labelIsSource ? undefined : mark.label),
    );
    token.addEventListener("mouseenter", (event) => {
      host.onTokenHover(mark.id);
      showElementTooltip(token, mark);
    });
    token.addEventListener("mouseleave", () => {
      host.onTokenHover(null);
      hideElementTooltip();
    });
    return token;
  }

  /* ---------- 元素 tag 悬浮明细 ---------- */

  let tooltipEl: HTMLElement | null = null;
  let tooltipTimer: ReturnType<typeof setTimeout> | null = null;

  function ensureTooltipEl(): HTMLElement {
    if (tooltipEl && document.body.contains(tooltipEl)) {
      return tooltipEl;
    }
    tooltipEl = document.createElement("div");
    tooltipEl.className = "composer-el-tooltip";
    tooltipEl.setAttribute("role", "tooltip");
    document.body.appendChild(tooltipEl);
    return tooltipEl;
  }

  function showElementTooltip(token: HTMLElement, mark: ComposerElementMark) {
    if (tooltipTimer) {
      clearTimeout(tooltipTimer);
    }
    tooltipTimer = setTimeout(() => {
      const tip = ensureTooltipEl();
      const detail = formatElementDetail(mark.ref);
      tip.innerHTML = "";
      const title = document.createElement("div");
      title.className = "composer-el-tooltip-title";
      title.textContent = mark.label;
      tip.appendChild(title);
      for (const line of detail.split("\n")) {
        const row = document.createElement("div");
        row.className = "composer-el-tooltip-row";
        row.textContent = line;
        tip.appendChild(row);
      }
      tip.style.display = "block";
      const rect = token.getBoundingClientRect();
      const tipW = 280;
      let left = rect.left;
      let top = rect.bottom + 6;
      if (left + tipW > window.innerWidth - 8) {
        left = Math.max(8, window.innerWidth - tipW - 8);
      }
      if (top + 140 > window.innerHeight) {
        top = Math.max(8, rect.top - 8 - 120);
      }
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    }, 120);
  }

  function hideElementTooltip() {
    if (tooltipTimer) {
      clearTimeout(tooltipTimer);
      tooltipTimer = null;
    }
    if (tooltipEl) {
      tooltipEl.style.display = "none";
    }
  }

  function disposeTooltip(): void {
    hideElementTooltip();
    if (tooltipEl?.parentElement) {
      tooltipEl.parentElement.removeChild(tooltipEl);
    }
    tooltipEl = null;
  }

  function renderToken(segment: Segment): HTMLElement {
    if (segment.reference) {
      const token = el("span", "composer-token composer-token-reference");
      token.contentEditable = "false";
      token.title = segment.reference.target;
      token.setAttribute("aria-label", segment.reference.label);
      token.append(
        el("span", "composer-token-prefix", segment.text),
        renderTag(h(ReferenceIcon, { reference: segment.reference }), "", segment.reference.label),
      );
      return token;
    }
    const mark = (host.elements() ?? []).find(
      (item) => item.token === segment.text || item.id === segment.attachmentId,
    );
    if (mark) {
      return renderElementToken(mark);
    }

    const att = host.attachments().find((item) => item.id === segment.attachmentId);
    // 主体（源文本去前缀字符）；目录部分并入隐藏前缀，chip 仅展示 basename，
    // 隐藏字符仍计入 textContent，保证与源文本一致（光标偏移依赖它）
    const body = att?.name ?? segment.text.slice(1);
    const slash = body.lastIndexOf("/");
    const name = slash >= 0 && slash < body.length - 1 ? body.slice(slash + 1) : body;
    const prefixText = segment.text.slice(0, segment.text.length - name.length);
    const token = el("span", "composer-token composer-token-file");
    token.contentEditable = "false";
    token.title = att?.path ?? segment.text;
    if (segment.attachmentId) {
      token.dataset.attachmentId = segment.attachmentId;
    }
    const label = el("span", "composer-token-view");
    mountTokenView(h(FileTag, {
      path: att?.path ?? body,
      name,
      kind: body.endsWith("/") ? "directory" : "file",
      size: "compact",
      class: "composer-token-tag",
    }, { default: () => h("span", { class: "composer-token-name" }, name) }), label);
    token.append(el("span", "composer-token-prefix", prefixText), label);
    token.addEventListener("mouseenter", () => host.onTokenHover(segment.attachmentId ?? null));
    token.addEventListener("mouseleave", () => host.onTokenHover(null));
    return token;
  }

  /** 前缀保留在 textContent 中，但不参与 token 的布局。 */
  function renderSkillToken(text: string): HTMLElement {
    const name = text.slice("/skill:".length);
    const token = el("span", "composer-token composer-token-skill");
    token.contentEditable = "false";
    token.title = i18n.global.t("app.composer.skillTokenTitle", { name });
    token.append(
      el("span", "composer-token-prefix", "/skill:"),
      renderTag(h(Sparkles, { "aria-hidden": "true" }), name),
    );
    return token;
  }

  /** MCP 工具引用：与技能同构 —— 扳手 icon + 名称；源文本保留 `#mcp:服务.工具` 供 Agent 感知 */
  function renderMcpToken(text: string): HTMLElement {
    const name = text.slice("#mcp:".length);
    const token = el("span", "composer-token composer-token-mcp");
    token.contentEditable = "false";
    token.title = i18n.global.t("app.composer.mcpTokenTitle", { name });
    token.append(
      el("span", "composer-token-prefix", "#mcp:"),
      renderTag(h(Wrench, { "aria-hidden": "true" }), name),
    );
    return token;
  }

  /**
   * 裸 URL：链接样式但仍可编辑；普通点击落光标，Cmd(macOS)/Ctrl(其它)+点击才打开，
   * 避免编辑正文时误跳。打开走应用统一入口（http/https → 右栏浏览器）。
   */
  function renderUrl(text: string): HTMLElement {
    const node = el("span", "composer-link-url", text);
    node.dataset.url = text;
    node.title = i18n.global.t("app.composer.urlOpenHint", { modifier: shortcutKeyLabel("Cmd") });
    node.addEventListener("mousedown", (event) => {
      if (event.metaKey || event.ctrlKey) {
        // 拦下默认动作：带修饰键点击不放光标，避免打开链接时顺带改动正文
        event.preventDefault();
      }
    });
    node.addEventListener("click", (event) => {
      if (!event.metaKey && !event.ctrlKey) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void openAppLink(text);
    });
    return node;
  }

  function renderSegments(segments: Segment[]): Node[] {
    return segments.map((segment) => {
      switch (segment.kind) {
        case "bold":
          return renderBold(segment.text);
        case "link":
          return renderLink(segment.text);
        case "marker":
          return el("span", "composer-md-marker", segment.text);
        case "token":
          return renderToken(segment);
        case "skill":
          return renderSkillToken(segment.text);
        case "mcp":
          return renderMcpToken(segment.text);
        case "url":
          return renderUrl(segment.text);
        default:
          return document.createTextNode(segment.text);
      }
    });
  }

  return {
    renderSegments,
    unmountTokenViews,
    disposeTooltip,
  };
}
