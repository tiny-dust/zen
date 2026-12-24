<script setup lang="ts">
import { IconRefresh as RefreshCw, IconDeviceFloppy as Save } from "@tabler/icons-vue";
import { useElementSize } from "@vueuse/core";
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import FileLabel from "@/components/files/FileLabel.vue";
import {
  isAbsolutePathLike,
  isHtmlRefPath,
  pathToFileUrl,
  resolveFileRefPath,
  splitLineAnchor,
  toPosixPath,
  toWorkspaceRelativePath,
} from "@/components/files/file-ref";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import FileRenameDialog from "@/components/right/FileRenameDialog.vue";
import WorkspaceLauncher from "./WorkspaceLauncher.vue";
import FileTreeNode from "@/components/right/FileTreeNode.vue";
import FileViewer from "@/components/right/FileViewer.vue";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import FeatureIcon from "@/components/icon/FeatureIcon.vue";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { classifyPathRef } from "@/lib/path-ref";
import { useBrowserStore } from "@/stores/browser";
import { useChatStore } from "@/stores/chat";
import { useGitStore } from "@/stores/git";
import { useRightPanelStore } from "@/stores/right-panel";
import { useSessionWorktreeStore } from "@/stores/session-worktree";
import { useWorkspaceStore } from "@/stores/workspace";

import {
  isPathUnder,
  joinRelPath,
  parentDirPath,
  pasteTargetDir,
  pickPanelRoot,
  remapSetAfterRename,
} from "./file-tree-ops";

import type { WorkspaceFile } from "@vela/shared";
import type { FileTreeNode as FileNode } from "@/components/right/panel-nodes";
import type { FileTreeAction } from "./file-tree-ops";

const { t } = useI18n();
const workspaceStore = useWorkspaceStore();
const chatStore = useChatStore();
const worktreeStore = useSessionWorktreeStore();
const rightPanel = useRightPanelStore();
const files = ref<WorkspaceFile[]>([]);
const loading = ref(false);
const listError = ref("");
let listRequest = 0;
const selected = ref("");
const rootError = computed(() => chatStore.persistedSessionId && worktreeStore.rootError(chatStore.sessionId));
/** 消息流行号锚点（:12 / #L12）拆出的定位行 */
const selectedLine = ref<number | undefined>(undefined);
const expanded = ref(new Set<string>([""]));
const query = ref("");
const viewerRef = ref<InstanceType<typeof FileViewer> | null>(null);
const viewerDirty = ref(false);
const viewerSaving = ref(false);

/** 树/预览分割比例（%）：由 Resizable 的 min/max 负责钳制，这里只跟随 */
const filePanel = ref<HTMLElement | null>(null);
const { width: panelWidth } = useElementSize(filePanel);
// 改变方向时保留同一个编辑器实例，避免拖动右栏时丢失未保存内容。
const stacked = computed(() => panelWidth.value > 0 && panelWidth.value < 560);
const splitPct = ref(42);
const SPLIT_MIN = 18;
const SPLIT_MAX = 66;

function onSplitResize(size: number) {
  splitPct.value = size;
}

/**
 * 公共区会话没有工作区，Agent 把文件写在会话缓存目录；文件面板必须用同一个根，
 * 否则引用是相对路径、FileViewer 拿不到 root 就会显示空白。
 */
const treeRoot = computed(() => pickPanelRoot(
  worktreeStore.cwd(chatStore.sessionId, workspaceStore.pathOf(chatStore.sessionWorkspaceId)),
  "",
));
const fileCount = computed(() => files.value.filter((item) => !item.isDir).length);

const tree = computed<FileNode[]>(() => {
  const root: FileNode = { name: "", path: "", isDir: true, children: [] };
  const map = new Map<string, FileNode>([["", root]]);
  const q = query.value.trim().toLowerCase();
  const source = q
    ? files.value.filter((item) => !item.isDir && item.path.toLowerCase().includes(q))
    : files.value;

  for (const file of source) {
    const parts = file.path.split("/");
    let parent = root;
    let acc = "";
    for (let i = 0; i < parts.length; i += 1) {
      const name = parts[i];
      if (!name) {
        continue;
      }
      acc = acc ? `${acc}/${name}` : name;
      const isLeafFile = i === parts.length - 1 && !file.isDir;
      let node = map.get(acc);
      if (!node) {
        node = { name, path: acc, isDir: !isLeafFile, children: [] };
        map.set(acc, node);
        parent.children.push(node);
      }
      parent = node;
    }
  }
  sortNodes(root.children);
  return root.children;
});

function sortNodes(nodes: FileNode[]) {
  nodes.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  for (const node of nodes) {
    if (node.children.length) {
      sortNodes(node.children);
    }
  }
}

async function reload() {
  await worktreeStore.load(chatStore.persistedSessionId).catch(() => undefined);
  await load();
}

async function load() {
  const request = ++listRequest;
  listError.value = "";
  const zen = window.vela;
  const root = treeRoot.value;
  if (!zen || !root) {
    loading.value = false;
    files.value = [];
    return;
  }
  loading.value = true;
  try {
    const found = await zen.workspace.listFiles(root);
    if (request === listRequest && treeRoot.value === root) files.value = found;
  } catch (cause) {
    if (request === listRequest && treeRoot.value === root) listError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === listRequest && treeRoot.value === root) loading.value = false;
  }
}

/** 引用是否指向目录：文件清单优先，未加载时按引用形态兜底 */
function isDirPath(rel: string): boolean {
  if (!rel) {
    return true;
  }
  if (files.value.some((item) => item.isDir && item.path === rel)) {
    return true;
  }
  if (files.value.some((item) => item.path.startsWith(`${rel}/`))) {
    return true;
  }
  if (files.value.some((item) => !item.isDir && item.path === rel)) {
    return false;
  }
  return classifyPathRef(rel) === "dir" || rel.endsWith("/");
}

watch(selected, () => { viewerDirty.value = viewerSaving.value = false; });
const selectedIsDir = computed(() => !!selected.value && isDirPath(selected.value));

/** .html/.htm 引用左键 → 内置浏览器打开（file:// URL）；无根可挂时返回 false 走原有行为 */
function openHtmlInBrowser(refPath: string): boolean {
  const abs = resolveFileRefPath(refPath, treeRoot.value);
  const url = pathToFileUrl(abs);
  if (!url) {
    return false;
  }
  void useBrowserStore().openUrl(url);
  return true;
}

function toggle(node: FileNode) {
  if (!node.isDir) {
    if (isHtmlRefPath(node.path) && openHtmlInBrowser(node.path)) {
      return;
    }
    selected.value = node.path;
    selectedLine.value = undefined;
    return;
  }
  const next = new Set(expanded.value);
  if (next.has(node.path)) {
    next.delete(node.path);
  } else {
    next.add(node.path);
  }
  expanded.value = next;
}

const fileView = computed(() => rightPanel.fileView(treeRoot.value));
watch(
  fileView,
  (view, previous, onCleanup) => {
    if (previous) {
      copyBuffer.value = null;
      renameTarget.value = null;
      deleteTarget.value = null;
      renamePending.value = deletePending.value = false;
    }
    files.value = [];
    viewerDirty.value = viewerSaving.value = false;
    selected.value = view.selected;
    selectedLine.value = view.line;
    query.value = view.query;
    expanded.value = view.expanded;
    splitPct.value = view.splitPct;
    onCleanup(() => {
      view.selected = selected.value;
      view.line = selectedLine.value;
      view.query = query.value;
      view.expanded = expanded.value;
      view.splitPct = splitPct.value;
    });
    void load();
  },
  { immediate: true },
);

/** Agent 写文件后自动刷新树与当前预览（本地有未保存修改时不覆盖） */
watch(
  () => chatStore.filesRevision,
  () => {
    void load();
    if (!viewerDirty.value) {
      viewerRef.value?.render();
    }
  },
);

function onViewerDirty(dirty: boolean) {
  viewerDirty.value = dirty;
  if (!dirty) {
    viewerSaving.value = false;
  }
}

async function saveViewer() {
  if (!treeRoot.value) return;
  const viewer = viewerRef.value;
  viewerSaving.value = true;
  const ok = await viewer?.save();
  if (viewer !== viewerRef.value) return;
  viewerSaving.value = false;
  if (ok) {
    viewerDirty.value = false;
    void useGitStore().refreshStatus();
  }
}

function revertViewer() {
  viewerRef.value?.revert();
  viewerDirty.value = false;
}

// 消息流点击文件名 → 展开祖先目录并打开该文件；目录引用就地展开不进编辑器
watch(
  [() => rightPanel.pendingReveal, treeRoot],
  ([raw]) => {
    if (!raw || worktreeStore.rootBlocked(chatStore.sessionId)) {
      return;
    }
    rightPanel.pendingReveal = "";
    const { file, line } = splitLineAnchor(raw);
    let rel = toPosixPath(file);
    if (rel === ".") {
      rel = "";
    }
    if (isAbsolutePathLike(rel)) {
      // 工作区内绝对路径折算成树内相对路径；工作区外保留绝对路径走预览回退
      rel = toWorkspaceRelativePath(rel, treeRoot.value) ?? rel;
    }
    // .html/.htm 引用改道内置浏览器（openUrl 会自动展开右栏浏览器面板）
    if (isHtmlRefPath(rel) && openHtmlInBrowser(rel)) {
      return;
    }
    if (!isAbsolutePathLike(rel)) {
      const segments = rel.split("/").filter(Boolean);
      const dirSegments = isDirPath(rel) ? segments : segments.slice(0, -1);
      const next = new Set(expanded.value);
      let acc = "";
      for (const segment of dirSegments) {
        acc = acc ? `${acc}/${segment}` : segment;
        next.add(acc);
      }
      expanded.value = next;
    }
    selectedLine.value = line;
    selected.value = rel;
    if (!files.value.length) {
      void load();
    }
  },
  { immediate: true },
);

// ---- 右键菜单：FileTreeNode 上报动作，这里统一处理 ----

/** 内部剪贴板缓冲：右键「复制」后供「粘贴」使用 */
const copyBuffer = ref<{ path: string; isDir: boolean } | null>(null);
/** 「在 Finder/资源管理器中显示」文案：platformInfo 按平台给出，未返回前回退语言包 */
const showInFolderLabel = ref("");
const renameTarget = ref<{ path: string; name: string } | null>(null);
const renamePending = ref(false);
const deleteTarget = ref<{ path: string; name: string; isDir: boolean } | null>(null);
const deletePending = ref(false);

onMounted(() => {
  void window.vela?.shell
    .platformInfo()
    .then((info) => {
      showInFolderLabel.value = info.showInFolderLabel || showInFolderLabel.value;
    })
    .catch(() => undefined);
});

/** IPC 结果兜底：reject 时折成 {ok:false}，避免无人 catch 的 Promise 静默吞错 */
function ipcFallback(err: unknown): { ok: false; error: string } {
  return { ok: false, error: err instanceof Error ? err.message : String(err) };
}

function absPathOf(rel: string): string {
  return resolveFileRefPath(rel, treeRoot.value);
}

async function copyTextToClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    toast.err(t("panels.copyClipboardFailed"));
  }
}

async function openWithSystemApp(node: FileNode) {
  const zen = window.vela;
  if (!zen) {
    return;
  }
  const result = await zen.shell.openPath(absPathOf(node.path)).catch(ipcFallback);
  if (!result.ok) {
    toast.err(result.error ?? t("panels.openFailed"));
  }
}

async function revealInFolder(node: FileNode) {
  const zen = window.vela;
  if (!zen) {
    return;
  }
  const result = await zen.shell.showInFolder(absPathOf(node.path)).catch(ipcFallback);
  if (!result.ok) {
    toast.err(result.error ?? t("panels.revealFailed"));
  }
}

async function pasteInto(destDirRel: string) {
  const zen = window.vela;
  const buffer = copyBuffer.value;
  const root = treeRoot.value;
  if (!zen || !buffer || !root) {
    return;
  }
  const result = await zen.workspace.copy(root, buffer.path, destDirRel).catch(ipcFallback);
  if (root !== treeRoot.value || buffer !== copyBuffer.value) return;
  if (!result.ok) {
    toast.err(result.error ?? t("panels.pasteFailed"));
    return;
  }
  await load();
  void useGitStore().refreshStatus();
}

/** 文件树成功变更后的公共收尾：刷新文件树 + git 状态 */
async function refreshAfterChange() {
  await load();
  void useGitStore().refreshStatus();
}

function onTreeAction(action: FileTreeAction, node: FileNode) {
  switch (action) {
    case "open":
      // 目录=切换展开；文件=系统默认应用打开
      if (node.isDir) {
        toggle(node);
      } else {
        void openWithSystemApp(node);
      }
      break;
    case "reveal":
      void revealInFolder(node);
      break;
    case "copy-relative":
      void copyTextToClipboard(node.path);
      break;
    case "copy-absolute":
      void copyTextToClipboard(absPathOf(node.path));
      break;
    case "copy":
      copyBuffer.value = { path: node.path, isDir: node.isDir };
      break;
    case "paste":
      void pasteInto(pasteTargetDir(node.path, node.isDir));
      break;
    case "rename":
      renameTarget.value = { path: node.path, name: node.name };
      break;
    case "delete":
      deleteTarget.value = { path: node.path, name: node.name, isDir: node.isDir };
      break;
  }
}

async function confirmRename(newName: string) {
  const zen = window.vela;
  const target = renameTarget.value;
  const root = treeRoot.value;
  if (!zen || !target || !root) {
    return;
  }
  renamePending.value = true;
  const result = await zen.workspace.renameEntry(root, target.path, newName).catch(ipcFallback);
  if (root !== treeRoot.value || target !== renameTarget.value) return;
  renamePending.value = false;
  if (!result.ok) {
    toast.err(result.error ?? t("panels.renameFailed"));
    return;
  }
  const nextRel = joinRelPath(parentDirPath(target.path), newName);
  // 同步 expanded 集合里的路径前缀；预览指向旧路径时直接清掉选中
  expanded.value = remapSetAfterRename(expanded.value, target.path, nextRel);
  if (isPathUnder(selected.value, target.path)) {
    selected.value = "";
    selectedLine.value = undefined;
  }
  renameTarget.value = null;
  await refreshAfterChange();
}

async function confirmDelete() {
  const zen = window.vela;
  const target = deleteTarget.value;
  const root = treeRoot.value;
  if (!zen || !target || !root) {
    return;
  }
  deletePending.value = true;
  const result = await zen.workspace.trash(root, target.path).catch(ipcFallback);
  if (root !== treeRoot.value || target !== deleteTarget.value) return;
  deletePending.value = false;
  if (!result.ok) {
    toast.err(result.error ?? t("panels.deleteFailed"));
    return;
  }
  if (isPathUnder(selected.value, target.path)) {
    selected.value = "";
    selectedLine.value = undefined;
  }
  deleteTarget.value = null;
  await refreshAfterChange();
}
</script>

<template>
  <div ref="filePanel" class="flex min-h-0 min-w-0 flex-1">
  <div
    v-if="!treeRoot && !selected && !rootError"
    class="flex min-w-0 flex-1 flex-col"
  >
    <div class="inspector-toolbar font-semibold">{{ t("panels.workspaceFiles") }}</div>
    <WorkspaceLauncher />
  </div>
  <ResizablePanelGroup v-else :direction="stacked ? 'vertical' : 'horizontal'" class="min-h-0 flex-1">
    <ResizablePanel
      :order="1"
      :default-size="splitPct"
      :min-size="SPLIT_MIN"
      :max-size="SPLIT_MAX"
      class="min-h-0 min-w-0 overflow-hidden"
      @resize="onSplitResize"
    >
      <div class="flex h-full min-h-0 w-full flex-col gap-1.5">
      <div class="inspector-toolbar">
        <span
          class="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--color-txt-strong)]"
        >
          {{ t("panels.workspaceFiles") }}
        </span>
        <span class="flex-none text-[12px] tabular-nums text-[var(--color-dim)]">{{ fileCount }}</span>
        <Button
          variant="ghost"
          size="icon-xs"
          :aria-label="t('panels.refreshFileList')"
          :title="t('panels.refresh')"
          :aria-busy="loading"
          :disabled="loading"
          @click="reload"
        >
          <RefreshCw :class="loading ? 'animate-spin' : ''" />
        </Button>
      </div>
      <Input
        v-model="query"
        type="search"
        variant="ghost"
        class="h-7 w-full flex-none rounded-md border border-[var(--color-line)] bg-[var(--color-input-bg)] px-2 text-[12px] md:text-[12px] text-[var(--color-txt-strong)] outline-none placeholder:text-[var(--color-composer-placeholder)] focus-visible:border-ring"
        :placeholder="t('panels.filterFiles')"
        :aria-label="t('panels.filterFiles')"
        @keydown.esc.stop="query = ''"
      />
      <ContextMenu>
        <!-- 树空白处右键 = 粘贴到工作区根（无缓冲时禁用）；行内右键由 FileTreeNode 自带菜单处理 -->
        <ContextMenuTrigger as-child>
          <div class="flex min-h-0 flex-1 flex-col">
            <p v-if="rootError" class="m-0 overflow-auto px-1 text-[12px] text-[var(--color-err)] [overflow-wrap:anywhere]" role="alert">{{ rootError }}</p>
            <p v-else-if="!treeRoot" class="m-0 px-1 text-[12px] text-[var(--color-dim)]">
              {{ t("panels.workspaceUnbound") }}
            </p>
            <p
              v-else-if="loading && !files.length"
              class="m-0 px-1 text-[12px] text-[var(--color-dim)]"
            >
              {{ t("panels.loading") }}
            </p>
            <div v-else-if="listError" role="alert" class="min-h-0 overflow-auto px-1 text-xs text-[var(--color-err)] [overflow-wrap:anywhere]">
              <p class="m-0">{{ listError }}</p>
              <Button variant="outline" size="xs" class="mt-1" @click="reload">{{ t('common.retry') }}</Button>
            </div>
            <p v-else-if="!tree.length" class="m-0 px-1 text-[12px] text-[var(--color-dim)]">
              {{ query ? t("panels.noMatchFiles") : t("panels.emptyDir") }}
            </p>
            <div v-else class="min-h-0 flex-1 overflow-auto">
              <FileTreeNode
                v-for="node in tree"
                :key="node.path"
                :node="node"
                :expanded="expanded"
                :selected="selected"
                :can-paste="!!copyBuffer"
                :show-in-folder-label="showInFolderLabel || t('panels.showInFolder')"
                @toggle="toggle"
                @action="onTreeAction"
              />
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent class="min-w-44">
          <ContextMenuItem :disabled="!copyBuffer" @select="copyBuffer && pasteInto('')">
            {{ t("panels.paste") }}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      </div>
    </ResizablePanel>

    <ResizableHandle />

    <ResizablePanel :order="2" class="min-h-0 min-w-0 overflow-hidden">
      <div class="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <div v-if="selected" class="flex flex-none items-center gap-1 pb-1">
        <FileLabel
          :path="selected"
          :root="treeRoot ?? ''"
          class="flex-1 font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-mut)]"
        />
        <template v-if="viewerDirty">
          <Button
            variant="ghost"
            size="sm"
            class="h-6 px-1.5 text-[11px]"
            :disabled="viewerSaving"
            @click="revertViewer"
          >
            {{ t("panels.discard") }}
          </Button>
          <Button
            size="sm"
            class="h-6 px-1.5 text-[11px]"
            :disabled="viewerSaving"
            @click="saveViewer"
          >
            <Save :size="12" data-icon="inline-start" />{{ t("panels.save") }}
          </Button>
        </template>
      </div>
      <div
        v-if="!selected"
        class="flex flex-1 flex-col items-center justify-center gap-2 text-[var(--color-dim)]"
      >
        <FeatureIcon name="file" class="size-5" />
        <p class="m-0 text-[12px]">{{ t("panels.selectFileHint") }}</p>
      </div>
      <div
        v-else-if="selectedIsDir"
        class="flex flex-1 flex-col items-center justify-center gap-2 text-[var(--color-dim)]"
      >
        <FeatureIcon name="project" class="size-5" />
        <p class="m-0 max-w-full truncate px-2 text-[12px]">
          {{ t("panels.dirLabel", { path: selected }) }}
        </p>
      </div>
        <FileViewer
          v-else
          :key="`viewer-${treeRoot}-${selected}`"
          ref="viewerRef"
          :can-write="(root) => root === treeRoot && !worktreeStore.rootBlocked(chatStore.sessionId)"
          :drafts="fileView.drafts"
          :path="selected"
          :root="treeRoot"
          :line="selectedLine"
          @dirty-change="onViewerDirty"
          @saved="onViewerDirty(false)"
        />
      </div>
    </ResizablePanel>

    <FileRenameDialog
      :open="!!renameTarget"
      :name="renameTarget?.name ?? ''"
      :path="renameTarget?.path ?? ''"
      :pending="renamePending"
      @update:open="(open) => !open && (renameTarget = null)"
      @confirm="confirmRename"
    />
    <ConfirmDialog
      :open="!!deleteTarget"
      :title="
        deleteTarget
          ? t(
              deleteTarget.isDir ? 'panels.deleteDirTitle' : 'panels.deleteFileTitle',
              { name: deleteTarget.name },
            )
          : ''
      "
      :description="deleteTarget ? t('panels.deleteDesc', { path: deleteTarget.path }) : ''"
      :confirm-label="t('panels.moveToTrash')"
      :pending="deletePending"
      @update:open="(open) => !open && (deleteTarget = null)"
      @confirm="confirmDelete"
    />
  </ResizablePanelGroup>
  </div>
</template>
