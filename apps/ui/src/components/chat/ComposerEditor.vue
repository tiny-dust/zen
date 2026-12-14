<script setup lang="ts">
import { getCurrentInstance, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

import { caretOffsetIn, selectionOffsetsIn, setCaretAt } from "@/lib/composer-caret";
import { parseSegments, snapToToken } from "@/lib/composer-segments";
import { createTokenView } from "@/lib/composer-token-view";

import type { ComposerAttachment } from "@/stores/chat-types";
import type { ComposerElementMark } from "@/lib/browser-element";
import type { MentionExcludeRange } from "@/lib/composer-segments";

const props = defineProps<{
  modelValue: string;
  /** 已添加的附件：正文里 `$文件名` 会被渲染成可悬浮的引用 token */
  attachments: ComposerAttachment[];
  /** 浏览器标注元素：正文里 `$el:id` 渲染为链接 chip，title/明细见 tooltip */
  elements?: ComposerElementMark[];
  placeholder?: string;
  disabled?: boolean;
  /** @/$ 文件弹层打开时的输入中 token 范围：期间该提及保持纯文本，选中后才变 tag */
  mentionExclude?: MentionExcludeRange | null;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: string): void;
  (e: "tokenHover", attachmentId: string | null): void;
}>();

const editorEl = ref<HTMLDivElement | null>(null);
/** IME 组合期间跳过重渲染，避免打断中文输入 */
let composing = false;

// ---------- 装饰渲染：token 视图（含 tooltip）由工厂持有，状态随编辑器实例隔离 ----------

const tokenView = createTokenView({
  appContext: getCurrentInstance()?.appContext,
  onTokenHover: (id) => emit("tokenHover", id),
  attachments: () => props.attachments,
  elements: () => props.elements,
});

// ---------- 源文本模型：DOM 的 textContent 即 markdown 源文本，装饰只改样式不改字符 ----------

function currentSource(): string {
  return editorEl.value?.textContent ?? "";
}

/** 全量重渲染（装饰不改字符，重渲染后按偏移恢复光标） */
function render(source: string, caret: number | null, exclude = props.mentionExclude): void {
  const el = editorEl.value;
  if (!el) {
    return;
  }
  tokenView.unmountTokenViews();
  el.replaceChildren(
    ...tokenView.renderSegments(
      parseSegments(source, props.attachments, props.elements, exclude),
    ),
  );
  if (caret !== null) {
    setCaretAt(el, caret);
  }
}

/** 改写源文本并同步到 v-model */
function applySource(source: string, caret: number, exclude?: MentionExcludeRange): void {
  emit("update:modelValue", source);
  render(source, caret, exclude);
}

// ---------- 光标与插入 ----------

function caretOffset(): number {
  return caretOffsetIn(editorEl.value);
}

function tokenBoundary(offset: number, edge: "start" | "end" | "nearest"): number {
  return snapToToken(
    parseSegments(currentSource(), props.attachments, props.elements, props.mentionExclude),
    offset,
    edge,
  );
}

function selectionOffsets(): { start: number; end: number } {
  return selectionOffsetsIn(editorEl.value);
}

function insertSourceAt(offset: number, text: string, replaceSelection = false, pendingMention = false): void {
  const el = editorEl.value;
  if (!el || !text || props.disabled || composing) {
    return;
  }
  const source = currentSource();
  const selected = selectionOffsets();
  const hasSelection = replaceSelection && selected.start !== selected.end;
  const safe = tokenBoundary(Math.min(Math.max(offset, 0), source.length), hasSelection ? "start" : "nearest");
  const end = hasSelection ? tokenBoundary(selected.end, "end") : safe;
  el.focus();
  applySource(source.slice(0, safe) + text + source.slice(end), safe + text.length, pendingMention ? { start: safe, end: safe + text.length } : undefined);
}

// ---------- 事件 ----------

function onInput(): void {
  const source = currentSource();
  emit("update:modelValue", source);
  if (!composing) {
    render(source, caretOffset());
  }
}

function onCompositionStart(): void {
  composing = true;
}

function onCompositionEnd(): void {
  composing = false;
  onInput();
}

/** 引用按源文本复制，部分选中也保留完整引用，便于粘贴和发送。 */
function onClipboard(event: ClipboardEvent): void {
  const selected = selectionOffsets();
  if (!event.clipboardData || selected.start === selected.end) {
    return;
  }
  const start = tokenBoundary(selected.start, "start");
  const end = tokenBoundary(selected.end, "end");
  const source = currentSource();
  event.preventDefault();
  event.clipboardData.setData("text/plain", source.slice(start, end));
  if (event.type === "cut" && !props.disabled && !composing) {
    applySource(source.slice(0, start) + source.slice(end), start);
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (composing || event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || props.mentionExclude) {
    return;
  }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
    return;
  }
  const selected = selectionOffsets();
  if (selected.start !== selected.end) {
    return;
  }
  const direction = event.key === "ArrowLeft" ? -1 : 1;
  const next = selected.start + direction;
  const boundary = tokenBoundary(next, direction < 0 ? "start" : "end");
  if (boundary !== next) {
    event.preventDefault();
    setCaretAt(editorEl.value, boundary);
  }
}

/** Enter 换行 / 粘贴 / 拖文本统一收口为纯文本 \n 插入，防止 contenteditable 产生结构化节点 */
function onBeforeInput(event: InputEvent): void {
  const el = editorEl.value;
  if (!el || props.disabled || composing || event.isComposing) {
    return;
  }
  const selected = selectionOffsets();
  const start = tokenBoundary(selected.start, "start");
  const end = tokenBoundary(selected.end, "end");
  if (event.inputType.startsWith("delete")) {
    let from = start;
    let to = end;
    if (selected.start === selected.end && start === selected.start && end === selected.end) {
      from = event.inputType === "deleteContentBackward" ? tokenBoundary(start - 1, "start") : start;
      to = event.inputType === "deleteContentForward" ? tokenBoundary(end + 1, "end") : end;
    }
    const partialToken = start !== selected.start || end !== selected.end;
    const adjacentToken = selected.start === selected.end && to - from > 1;
    if (partialToken || adjacentToken) {
      event.preventDefault();
      const source = currentSource();
      applySource(source.slice(0, Math.max(0, from)) + source.slice(to), Math.max(0, from));
      return;
    }
  }
  if (event.inputType === "insertText" && event.data && (start !== selected.start || end !== selected.end)) {
    event.preventDefault();
    insertSourceAt(selected.start, event.data, true);
    return;
  }
  if (event.inputType === "insertParagraph") {
    // 普通 Enter 在 ChatComposer 拦截为发送；Shift+Enter / Cmd+Enter 走到这里换行
    event.preventDefault();
    insertSourceAt(caretOffset(), "\n", true);
    return;
  }
  if (event.inputType === "insertFromPaste" || event.inputType === "insertFromDrop") {
    const transfer = event.dataTransfer;
    const text = transfer?.files?.length ? "" : (transfer?.getData("text/plain") ?? "");
    event.preventDefault();
    if (text) {
      insertSourceAt(caretOffset(), text, true);
    }
  }
}

watch(
  () => props.modelValue,
  (value) => {
    if (composing || value === currentSource()) {
      return;
    }
    const focused = editorEl.value !== null && document.activeElement === editorEl.value;
    render(value, focused ? value.length : null);
  },
);

watch(() => props.attachments, () => {
  if (!composing) {
    render(currentSource(), caretOffset());
  }
}, { deep: true });

onMounted(() => {
  render(props.modelValue, null);
});

// 元素列表变化（标注插入/删除）后重渲染，保证 tag 立刻出现
watch(
  () => props.elements,
  () => {
    if (!composing) {
      render(currentSource(), caretOffset());
    }
  },
  { deep: true },
);

// 弹层打开/关闭或输入中 token 范围变化时重渲染：进行中的 @ 提及降级为纯文本
watch(
  () => props.mentionExclude,
  () => {
    if (!composing) {
      render(currentSource(), caretOffset());
    }
  },
);

onBeforeUnmount(() => {
  tokenView.disposeTooltip();
  tokenView.unmountTokenViews();
});

defineExpose({
  focus: () => {
    if (!composing) editorEl.value?.focus();
  },
  caretOffset,
  /** 在下一次重渲染完成后设置光标（供 setValue 之后的落点） */
  setCaretSoon: (offset: number) => {
    void nextTick(() => { if (!composing) setCaretAt(editorEl.value, offset); });
  },
  /** Menu actions restore the draft insertion point after focus moves to an overlay. */
  insertAtOffset: (offset: number, text: string) => insertSourceAt(offset, text, false, true),
  /** 在光标处插入源文本 */
  insertAtCaret: (text: string) => {
    insertSourceAt(caretOffset(), text, true);
  },
  /**
   * 在窗口坐标处插入源文本（拖放落点）；坐标不在编辑器内时返回 false
   */
  insertAtPoint: (x: number, y: number, text: string): boolean => {
    const el = editorEl.value;
    if (!el || props.disabled || !text) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
      return false;
    }
    const range = document.caretRangeFromPoint(x, y);
    if (!range || !el.contains(range.startContainer)) {
      return false;
    }
    const probe = document.createRange();
    probe.selectNodeContents(el);
    probe.setEnd(range.startContainer, range.startOffset);
    insertSourceAt(probe.toString().length, text);
    return true;
  },
});
</script>

<template>
  <!-- contenteditable 富输入：textContent 即源文本，md 语法与附件引用在渲染层装饰。
       aria-label 跟随 placeholder：建议回复的文本同时作为可访问名称，而不只是视觉提示 -->
  <div
    ref="editorEl"
    class="composer-editor w-full overflow-y-auto text-[var(--color-composer-fg)]"
    :contenteditable="disabled ? 'false' : 'true'"
    :data-placeholder="placeholder"
    :data-disabled="disabled ? 'true' : undefined"
    role="textbox"
    aria-multiline="true"
    :aria-label="placeholder"
    spellcheck="false"
    @input="onInput"
    @compositionstart="onCompositionStart"
    @compositionend="onCompositionEnd"
    @beforeinput="onBeforeInput"
    @copy="onClipboard"
    @cut="onClipboard"
    @keydown="onKeydown"
  ></div>
</template>

<!-- 动态创建的节点拿不到 scoped data-v，这里用 composer- 前缀类做组件级隔离 -->
<style>
.composer-editor {
  min-height: 48px;
  max-height: clamp(48px, 30cqh, 240px);
  padding-inline: 4px;
  font-size: var(--font-size-md);
  line-height: 1.6;
  caret-color: var(--color-accent);
  overscroll-behavior: contain;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  user-select: text;
  outline: none;
  cursor: text;
}

@container conversation (max-height: 440px) {
  .composer-editor { min-height: 28px; max-height: 22cqh; }
}

.composer-editor:empty::before {
  content: attr(data-placeholder);
  color: var(--color-composer-placeholder);
  pointer-events: none;
}

.composer-editor[data-disabled="true"] {
  opacity: 0.55;
  cursor: default;
}

/* md 语法标记：字符保留（源文本不变），仅视觉弱化/隐藏 */
.composer-md-mark {
  color: transparent;
}

.composer-md-marker {
  color: var(--color-dim);
}

.composer-md-bold-text {
  font-weight: 600;
  color: var(--color-txt-strong);
}

/* 正文里的链接地址：markdown 链接文字与裸 URL 同一套链接样式（颜色走主题 token） */
.composer-md-link-label,
.composer-link-url {
  color: var(--color-link);
  text-decoration: underline;
  text-decoration-color: color-mix(in srgb, var(--color-link) 45%, transparent);
  text-underline-offset: 2px;
}

.composer-md-url {
  color: var(--color-dim);
}

/* 原子引用只管理编辑边界；尺寸、行高、图标及省略均来自 Tag。 */
.composer-token,
.composer-token-view {
  display: inline-flex;
  min-width: 0;
  max-width: min(100%, 28ch);
  vertical-align: middle;
}

.composer-token {
  cursor: default;
}

.composer-token-prefix {
  display: none;
}

.composer-token-tag {
  max-width: 100%;
  color: var(--color-link);
  background: var(--color-chip-bg);
  border-color: var(--color-line-soft);
}

.composer-token-name[data-display-label]::after {
  content: attr(data-display-label);
}

.composer-token:hover .composer-token-name {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.composer-token-skill .composer-token-tag,
.composer-token-mcp .composer-token-tag {
  color: var(--color-accent);
}

.composer-token-element .composer-token-tag {
  border-color: color-mix(in srgb, var(--color-accent) 22%, var(--color-line-soft));
}

.composer-token-element .composer-token-name {
  color: var(--color-txt-strong);
}

.composer-token-element:hover .composer-token-tag {
  background: var(--color-menu-active);
  border-color: color-mix(in srgb, var(--color-accent) 40%, var(--color-line));
}

.composer-token-element:hover .composer-token-name {
  text-decoration: none;
}

/* 元素 tag 悬浮明细（挂在 body，避免被 editor overflow 裁切） */
.composer-el-tooltip {
  display: none;
  position: fixed;
  z-index: var(--z-tip, 90);
  width: 280px;
  max-width: min(280px, calc(100vw - 16px));
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--color-line);
  background: var(--color-raise);
  box-shadow: var(--shadow-tip, var(--shadow-menu));
  pointer-events: none;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.45;
  color: var(--color-txt);
}

.composer-el-tooltip-title {
  margin-bottom: 4px;
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 600;
  color: var(--color-txt-strong);
}

.composer-el-tooltip-row {
  color: var(--color-mut);
  word-break: break-all;
}
</style>
