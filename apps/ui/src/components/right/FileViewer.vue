<script setup lang="ts">
import { IconFileCode as FileCode } from "@tabler/icons-vue";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { oneDark } from "@codemirror/theme-one-dark";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { isAbsolutePathLike } from "@/components/files/file-ref";
import { useAppTheme } from "@/composables/useAppTheme";
import { isImagePath } from "@/lib/image-file";

const props = defineProps<{
  /** 文件相对路径（含文件名，用于推断语言）；空表示未选择 */
  path?: string;
  /** 工作区目录（绝对路径） */
  root?: string;
  drafts?: Map<string, { base: string; content: string }>;
  /** 消息流行号锚点：渲染后滚动定位到该行 */
  line?: number;
  /** Parent checks the live execution scope before any write, including editor shortcuts. */
  canWrite?: (root: string) => boolean;
}>();

const emit = defineEmits<{
  saved: [path: string];
  dirtyChange: [dirty: boolean];
}>();

const { t } = useI18n();
const hostEl = ref<HTMLDivElement | null>(null);
// 编辑器配色跟随应用主题：深色 oneDark，浅色走 CodeMirror 默认亮色
const { isDark } = useAppTheme();
/** 读不到的具体原因：区分「文件不存在」与「二进制/过大」，不用同一句话糊过去 */
const failure = ref<"missing" | "unsupported" | "">("");
/** unsupported 且主进程给了大小（字节）时展示，便于判断是否超大 */
const failureSize = ref<number | null>(null);
const truncated = ref(false);
const dirty = ref(false);
const saving = ref(false);
const saveError = ref("");
/** 图片文件：走 preview-file 的 data URL 渲染，不进 CodeMirror */
const imageDataUrl = ref("");
/** 图片缩放：fit（适应面板）↔ actual（原始尺寸） */
const imageZoomed = ref(false);
/** preview-file 回退通道（read-file 沙箱拒绝的工作区外文件）只读展示 */
const readonlyView = ref(false);
let view: EditorView | null = null;
/** 当前已加载的磁盘内容，用于脏检查与保存 */
let loadedContent = "";
let draftBase = "";
let diskChanged = false;
let openedPath = "";
let openedDrafts: typeof props.drafts;
let renderVersion = 0;

function preserveDraft() {
  if (view && openedPath && dirty.value && !readonlyView.value) {
    openedDrafts?.set(openedPath, { base: draftBase, content: view.state.doc.toString() });
  }
}

function langExtension(path: string) {
  const ext = path.includes(".") ? path.split(".").pop()!.toLowerCase() : "";
  switch (ext) {
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
      return javascript({ jsx: true });
    case "ts":
    case "mts":
    case "cts":
      return javascript({ typescript: true });
    case "tsx":
      return javascript({ jsx: true, typescript: true });
    case "css":
    case "scss":
    case "less":
      return css();
    case "html":
    case "htm":
    case "vue":
      return html();
    case "json":
    case "jsonc":
      return json();
    case "md":
    case "mdx":
      return markdown();
    case "py":
      return python();
    default:
      return [];
  }
}

function extensionList(path: string, readOnly: boolean) {
  return [
    lineNumbers(),
    history(),
    keymap.of([
      {
        key: "Mod-s",
        run: () => {
          void save();
          return true;
        },
      },
      ...defaultKeymap,
      ...historyKeymap,
      indentWithTab,
    ]),
    langExtension(path),
    isDark.value ? oneDark : [],
    EditorView.lineWrapping,
    ...(readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        dirty.value = view ? view.state.doc.toString() !== loadedContent : false;
        if (!dirty.value) {
          openedDrafts?.delete(openedPath);
          draftBase = loadedContent;
          diskChanged = false;
        }
        saveError.value = diskChanged ? t("panels.fileChangedOnDisk") : "";
        emit("dirtyChange", dirty.value);
      }
    }),
  ];
}

function destroyView() {
  if (view) {
    view.destroy();
    view = null;
  }
}

function render() {
  preserveDraft();
  destroyView();
  const version = ++renderVersion;
  openedPath = props.path || "";
  openedDrafts = props.drafts;
  diskChanged = false;
  failure.value = "";
  failureSize.value = null;
  truncated.value = false;
  dirty.value = false;
  saveError.value = "";
  loadedContent = "";
  imageDataUrl.value = "";
  imageZoomed.value = false;
  readonlyView.value = false;
  if (!props.path || (!props.root && !isAbsolutePathLike(props.path))) {
    return;
  }
  const zen = window.vela;
  if (!zen) {
    return;
  }
  // 图片：preview-file 返回 data URL，居中展示，不支持编辑
  if (isImagePath(props.path)) {
    void zen.workspace.previewFile(props.root, props.path).then((preview) => {
      if (version !== renderVersion) {
        return;
      }
      if (preview?.kind !== "image") {
        failure.value = preview ? "unsupported" : "missing";
        return;
      }
      imageDataUrl.value = preview.dataUrl;
    });
    return;
  }
  void zen.workspace.readFile(props.root, props.path).then((result) => {
    // 异步返回时组件可能已切换文件
    if (version !== renderVersion || !hostEl.value) {
      return;
    }
    if (result) {
      mountEditor(result.content, result.truncated, false);
      return;
    }
    // read-file 沙箱拒绝的场景（工作区外绝对路径等）：退化为 preview-file 只读展示
    void zen.workspace.previewFile(props.root, props.path!).then((preview) => {
      if (version !== renderVersion || !hostEl.value) {
        return;
      }
      if (!preview) {
        failure.value = "missing";
        return;
      }
      if (preview.kind === "unsupported") {
        failure.value = "unsupported";
        failureSize.value = typeof preview.size === "number" ? preview.size : null;
        return;
      }
      if (preview.kind === "image") {
        imageDataUrl.value = preview.dataUrl;
        return;
      }
      mountEditor(preview.content, preview.truncated, true);
    });
  });
}

function mountEditor(content: string, truncatedFile: boolean, readOnly: boolean) {
  if (!hostEl.value) {
    return;
  }
  failure.value = "";
  failureSize.value = null;
  truncated.value = truncatedFile;
  readonlyView.value = readOnly;
  loadedContent = content;
  const draft = readOnly ? undefined : openedDrafts?.get(openedPath);
  dirty.value = !!draft && draft.content !== content;
  draftBase = dirty.value && draft ? draft.base : content;
  diskChanged = draftBase !== content;
  if (diskChanged) saveError.value = t("panels.fileChangedOnDisk");
  if (!dirty.value && !readOnly) openedDrafts?.delete(openedPath);
  emit("dirtyChange", dirty.value);
  destroyView();
  view = new EditorView({
    parent: hostEl.value,
    state: EditorState.create({
      doc: draft?.content ?? content,
      extensions: extensionList(props.path!, readOnly),
    }),
  });
  applyLine();
}

/** 消息流行号锚点：把光标移到目标行并滚动到可视区 */
function applyLine() {
  if (!view || !props.line || props.line < 1) {
    return;
  }
  const target = Math.min(props.line, view.state.doc.lines);
  view.dispatch({
    selection: { anchor: view.state.doc.line(Math.max(1, target)).from },
    scrollIntoView: true,
  });
}

/** 保存当前编辑器内容到磁盘；成功后重置脏标记 */
async function save(): Promise<boolean> {
  const zen = window.vela;
  if (!zen || !view || !props.path || !props.root || saving.value) {
    return false;
  }
  if (props.canWrite && !props.canWrite(props.root)) {
    saveError.value = t("workspaceManagement.rootUnavailable");
    return false;
  }
  if (diskChanged) return false;
  if (!dirty.value) {
    return true;
  }
  saving.value = true;
  saveError.value = "";
  try {
    const version = renderVersion;
    const drafts = openedDrafts;
    const path = openedPath;
    const content = view.state.doc.toString();
    const result = await zen.workspace.writeFile(props.root, props.path, content);
    if (result.ok && drafts?.get(path)?.content === content) drafts.delete(path);
    if (version !== renderVersion || !view) return false;
    if (!result.ok) {
      saveError.value = result.error || t("panels.saveFailed");
      return false;
    }
    loadedContent = draftBase = content;
    dirty.value = view.state.doc.toString() !== content;
    if (dirty.value) return false;
    emit("saved", props.path);
    return true;
  } catch (error) {
    saveError.value = error instanceof Error ? error.message : t("panels.saveFailed");
    return false;
  } finally {
    saving.value = false;
  }
}

/** 丢弃本地修改并重新读盘 */
function revert() {
  dirty.value = false;
  openedDrafts?.delete(openedPath);
  render();
}

// 首次挂载时 path 已就绪也必须渲染；后续切换 path/root 再刷
watch(
  () => [props.path, props.root] as const,
  () => render(),
);

// 主题切换重建编辑器（CodeMirror 主题是初始化期扩展，就地换需重建）
watch(isDark, () => {
  if (!imageDataUrl.value) {
    render();
  }
});

watch(() => props.line, () => applyLine());

onMounted(() => {
  render();
});

onBeforeUnmount(() => {
  renderVersion++;
  preserveDraft();
  destroyView();
});

defineExpose({ render, save, revert, dirty, saving, saveError });
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <template v-if="path && (root || isAbsolutePathLike(path))">
      <div v-if="dirty || saveError" class="flex flex-none items-center gap-1.5 pb-1">
        <span v-if="dirty" class="text-[11px] text-[var(--color-accent)]">{{ t("panels.unsaved") }}</span>
        <span v-if="saveError" class="min-w-0 flex-1 break-words text-[11px] text-[var(--color-err)]">
          {{ saveError }}
        </span>
        <span v-else class="flex-1" />
      </div>
      <p
        v-if="failure"
        class="m-0 px-1 py-2 text-[12px] text-[var(--color-dim)]"
        role="status"
      >
        {{
          failure === "missing"
            ? t("panels.fileMissing")
            : failureSize != null
              ? t("panels.fileUnsupportedWithSize", { size: Math.round(failureSize / 1024) })
              : t("panels.fileUnsupported")
        }}
      </p>
      <!-- 图片：点击在适应面板 / 原始尺寸间切换 -->
      <div
        v-else-if="imageDataUrl"
        class="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-[var(--radius-sm)] bg-[var(--color-code-bg)]"
      >
        <img
          :src="imageDataUrl"
          :alt="path"
          class="block"
          :class="imageZoomed ? 'max-w-none cursor-zoom-out' : 'max-h-full max-w-full cursor-zoom-in'"
          @click="imageZoomed = !imageZoomed"
        >
      </div>
      <p
        v-else-if="isImagePath(path)"
        class="m-0 px-1 py-2 text-[12px] text-[var(--color-dim)]"
        role="status"
      >
        {{ t("panels.loading") }}
      </p>
      <template v-else>
        <p
          v-if="truncated"
          class="m-0 px-1 pb-1 text-[11px] text-[var(--color-accent)]"
          role="status"
        >
          {{ t("panels.fileTruncated") }}
        </p>
        <p
          v-if="readonlyView"
          class="m-0 px-1 pb-1 text-[11px] text-[var(--color-accent)]"
          role="status"
        >
          {{ t("panels.readonlyView") }}
        </p>
        <div
          ref="hostEl"
          class="zen-code-viewer min-h-0 flex-1 overflow-hidden font-[family-name:var(--font-mono)] text-[12px]"
        />
      </template>
    </template>
    <div v-else class="flex flex-1 flex-col items-center justify-center gap-2 text-[var(--color-dim)]">
      <FileCode class="size-5" aria-hidden="true" />
      <p class="m-0 text-[12px]">{{ t("panels.selectFileHint") }}</p>
    </div>
  </div>
</template>
