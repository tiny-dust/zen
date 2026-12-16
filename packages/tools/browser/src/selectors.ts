import type { BrowserElementRef } from "@vela/shared";

/** 把元素引用格式化进 composer / 系统提示，方便 AI 定位页面位置 */
export function formatElementForPrompt(ref: BrowserElementRef): string {
  const bits = [`selector=\`${ref.selector}\``, `tag=${ref.tag}`];
  if (ref.id) {
    bits.push(`id=${ref.id}`);
  }
  if (ref.text) {
    bits.push(`text="${ref.text}"`);
  }
  if (ref.ariaLabel) {
    bits.push(`aria-label="${ref.ariaLabel}"`);
  }
  if (ref.placeholder) {
    bits.push(`placeholder="${ref.placeholder}"`);
  }
  if (ref.role) {
    bits.push(`role=${ref.role}`);
  }
  if (ref.route) {
    bits.push(`route=${ref.route}`);
  }
  if (ref.domPath) {
    bits.push(`domPath=\`${ref.domPath}\``);
  }
  if (ref.sourceFiles?.length) {
    bits.push(`file=${ref.sourceFiles.join(",")}`);
  }
  bits.push(`rect=${ref.rect.width}x${ref.rect.height}@(${ref.rect.x},${ref.rect.y})`);
  bits.push(`page=${ref.pageUrl}`);
  return `[页面元素] ${bits.join(" ")}`;
}

/** 隔离世界共用同一套选择器、可编辑内容脱敏与源码定位逻辑。 */
const ELEMENT_DESCRIPTION = `
  function selectorFor(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id && !/^\\d/.test(el.id)) return "#" + CSS.escape(el.id);
    for (const attr of ["data-testid", "data-test"]) {
      const testId = el.getAttribute(attr);
      if (testId) return "[" + attr + '="' + CSS.escape(testId) + '"]';
    }
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 6) {
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(function(c){ return c.tagName === node.tagName; });
        if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")";
      }
      if (node.id && !/^\\d/.test(node.id)) {
        parts.unshift("#" + CSS.escape(node.id));
        break;
      }
      parts.unshift(part);
      node = parent;
      depth += 1;
    }
    return parts.join(" > ");
  }

  // 源码定位线索过滤：通用布局/状态类与 tailwind 风格工具类（p-4 / text-lg / hover:x 等）不算线索
  const GENERIC_CLASS_RE = /^(flex|grid|block|inline|hidden|container|wrapper|relative|absolute|fixed|sticky|active|open|selected|disabled)$/;
  const UTILITY_CLASS_RE = /^(p|m|w|h|min|max|text|bg|border|items|justify|gap|space|font|rounded|shadow|opacity|z|col|row|overflow|transition|duration|hover|focus|sm|md|lg|xl)-/;

  /** DOM 祖先链：最多 8 层，每层 tag + #id 或前 2 个类名，到 body 层停 */
  function domPathFor(el) {
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 8) {
      let part = node.tagName.toLowerCase();
      if (node.id && !/^\\d/.test(node.id)) {
        part += "#" + node.id;
      } else {
        const cls = (node.getAttribute("class") || "").split(/\\s+/).filter(Boolean).slice(0, 2);
        if (cls.length) part += "." + cls.join(".");
      }
      parts.unshift(part);
      if (node === document.body) break;
      node = node.parentElement;
      depth += 1;
    }
    return parts.join(" > ");
  }

  /** 源码定位线索：自身 id / testid + 自身与 4 层祖先的语义类名，去重后最多 16 条 */
  function sourceHintsFor(el) {
    const hints = [];
    const seen = {};
    function push(value) {
      if (!value || value.length > 60) return;
      const key = value.toLowerCase();
      if (seen[key]) return;
      seen[key] = true;
      hints.push(value);
    }
    if (el.id && !/^\\d/.test(el.id)) push(el.id);
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test");
    if (testId) push(testId);
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 5) {
      const raw = (node.getAttribute("class") || "").split(/\\s+/);
      for (const cls of raw) {
        if (!cls || cls.length < 4) continue;
        if (cls.indexOf("data-v-") === 0) continue;
        if (GENERIC_CLASS_RE.test(cls) || UTILITY_CLASS_RE.test(cls)) continue;
        push(cls);
      }
      node = node.parentElement;
      depth += 1;
    }
    return hints.slice(0, 16);
  }

  function describe(el) {
    const rect = el.getBoundingClientRect();
    const editable = "input, textarea, [contenteditable], [role=textbox]";
    const sensitive = el.closest(editable) || el.querySelector(editable);
    // 只提供可定位的页面地址，不携带授权码、查询串或 data: 文档内容。
    const hashRoute = location.hash.startsWith("#/") ? location.hash.split(/[?&]/)[0] : "";
    const route = location.protocol.startsWith("http") ? location.pathname + hashRoute : "";
    const text = (sensitive ? "" : (el.innerText ?? el.textContent ?? "")).trim().replace(/\\s+/g, " ").slice(0, 120);
    const selector = selectorFor(el).slice(0, 1024);
    const candidates = [selector];
    if (el.id && el.id.length <= 128) candidates.push("#" + CSS.escape(el.id));
    const name = (el.getAttribute("name") || "").slice(0, 128);
    if (name) candidates.push(el.tagName.toLowerCase() + '[name="' + name + '"]');
    return {
      selector: selector,
      selectorCandidates: candidates.filter(function(v, i, a){ return a.indexOf(v) === i; }),
      tag: el.tagName.toLowerCase(),
      id: (el.id || "").slice(0, 128),
      className: (el.getAttribute("class") || "").slice(0, 160),
      text: text,
      name: name,
      type: (el.getAttribute("type") || "").slice(0, 160),
      placeholder: (el.getAttribute("placeholder") || "").slice(0, 160),
      ariaLabel: (el.getAttribute("aria-label") || "").slice(0, 160),
      role: (el.getAttribute("role") || "").slice(0, 160),
      href: "",
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      pageUrl: route ? (location.origin + route).slice(0, 2048) : location.protocol,
      pageTitle: document.title.slice(0, 160),
      route: route.slice(0, 2048),
      domPath: domPathFor(el).slice(0, 1024),
      sourceHints: sourceHintsFor(el)
    };
  }

`;

/** 只做命中测试，不安装页面监听器、不合成鼠标/键盘事件。 */
export function annotationHitScript(x: number, y: number, preview: boolean): string {
  if (![x, y].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) return "null";
  return `(() => {
    const frame = window.__velaAnnotationFrame;
    if (!frame || frame.url !== location.href || frame.scrollY !== scrollY || frame.scrollX !== scrollX ||
        frame.viewportHeight !== innerHeight || frame.viewportWidth !== innerWidth) return null;
    const el = document.elementFromPoint(${x} * innerWidth, ${y} * innerHeight);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const rect = { x: r.x / innerWidth, y: r.y / innerHeight, width: r.width / innerWidth, height: r.height / innerHeight };
    ${preview ? "return { rect };" : ELEMENT_DESCRIPTION + "return { ...describe(el), rect };"}
  })()`;
}

/** 注入页面的拾取脚本源码（在 Electron 隔离世界执行） */
export const ELEMENT_PICK_SCRIPT = `(() => {
  if (window.__velaElementPickInstalled) { return "installed"; }
  window.__velaElementPickInstalled = true;
  const previousCursor = document.documentElement.style.cursor;
  const style = document.createElement("style");
  style.id = "vela-pick-style";
  style.textContent = \`
    #vela-pick-overlay{position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #ff6a2b;background:rgba(255,106,43,.12);box-sizing:border-box;display:none}
    #vela-pick-tip{position:fixed;z-index:2147483647;pointer-events:none;display:none;background:#181818;color:#f2f2f2;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;padding:4px 8px;border-radius:6px;border:1px solid #333;max-width:360px;word-break:break-all}
  \`;
  document.documentElement.appendChild(style);
  const box = document.createElement("div");
  box.id = "vela-pick-overlay";
  document.documentElement.appendChild(box);
  const tip = document.createElement("div");
  tip.id = "vela-pick-tip";
  document.documentElement.appendChild(tip);
  let tipTimer = null;

${ELEMENT_DESCRIPTION}
  function highlight(el) {
    const rect = el.getBoundingClientRect();
    box.style.display = "block";
    box.style.left = rect.left + "px";
    box.style.top = rect.top + "px";
    box.style.width = rect.width + "px";
    box.style.height = rect.height + "px";
  }

  function hideTip() {
    clearTimeout(tipTimer);
    tipTimer = null;
    tip.style.display = "none";
  }

  function onMove(event) {
    hideTip();
    const el = event.target;
    if (!(el instanceof Element)) return;
    highlight(el);
    tipTimer = setTimeout(function() {
      const rect = el.getBoundingClientRect();
      tip.style.left = Math.min(window.innerWidth - 200, Math.max(8, rect.left)) + "px";
      tip.style.top = Math.max(8, rect.top - 28) + "px";
      tip.textContent = selectorFor(el);
      tip.style.display = "block";
      tipTimer = null;
    }, 1000);
  }

  function onLeave(event) {
    if (event.relatedTarget !== null) return;
    hideTip();
    box.style.display = "none";
  }

  function suppress(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onClick(event) {
    if (window.__velaTrustedPick && !event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const el = event.target;
    if (!(el instanceof Element)) {
      cleanup();
      return;
    }
    const payload = describe(el);
    cleanup(true);
    if (typeof window.velaElementPicked === "function") {
      window.velaElementPicked(JSON.stringify(payload));
    }
  }

  function onKey(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      cleanup();
    }
  }

  function cleanup(picked) {
    hideTip();
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("mouseout", onLeave, true);
    for (const name of ["pointerdown", "mousedown", "pointerup", "mouseup"]) window.removeEventListener(name, suppress, true);
    window.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKey, true);
    box.remove();
    tip.remove();
    style.remove();
    window.__velaElementPickInstalled = false;
    window.__velaElementPickCleanup = null;
    document.documentElement.style.cursor = previousCursor;
    if (!picked && typeof window.velaElementPicked === "function") window.velaElementPicked(null);
  }

  window.__velaElementPickCleanup = cleanup;
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("mouseout", onLeave, true);
  for (const name of ["pointerdown", "mousedown", "pointerup", "mouseup"]) window.addEventListener(name, suppress, true);
  window.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKey, true);
  document.documentElement.style.cursor = "crosshair";
  return "started";
})()`;

export const ELEMENT_PICK_TEARDOWN = `(() => {
  if (typeof window.__velaElementPickCleanup === "function") {
    window.__velaElementPickCleanup();
  }
  return "ok";
})()`;
