<script setup lang="ts">
import { IconColumns2 as Columns2, IconExternalLink as ExternalLink, IconPlus as Plus, IconRefresh as RefreshCw, IconLayoutRows as Rows2, IconTerminal2 as SquareTerminal, IconX as X } from "@tabler/icons-vue";
import { useResizeObserver } from "@vueuse/core";
import { storeToRefs } from "pinia";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import { useTerminalPanes } from "@/composables/useTerminalPanes";
import { useChatStore } from "@/stores/chat";
import { useTerminalStore } from "@/stores/terminal";

import type { TerminalSessionInfo } from "@vela/shared";

const terminalStore = useTerminalStore();
const chatStore = useChatStore();
const { error, sessions, activeId, splitMode, visibleSessions } = storeToRefs(terminalStore);
const { t } = useI18n();
const { entries, setHostRef, mountVisible, disposeEntry, startResizeObserver } =
  useTerminalPanes();

const sessionList = ref<HTMLElement>();
function revealSession() {
  const list = sessionList.value;
  if (!list || !list.clientWidth) return;
  const row = list.querySelector<HTMLElement>('[aria-pressed="true"]')?.parentElement;
  if (!row) return;
  const bounds = list.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  if (rect.left < bounds.left) list.scrollLeft += rect.left - bounds.left;
  else if (rect.right > bounds.right) list.scrollLeft += rect.right - bounds.right;
  if (rect.top < bounds.top) list.scrollTop += rect.top - bounds.top;
  else if (rect.bottom > bounds.bottom) list.scrollTop += rect.bottom - bounds.bottom;
}
useResizeObserver(sessionList, revealSession);
watch(activeId, revealSession, { flush: "post" });

const renamingId = ref("");
const renameDraft = ref("");
const renameInputEl = ref<InstanceType<typeof Input> | null>(null);
let unbind: (() => void) | null = null;
let ipcDataOff: (() => void) | null = null;

const isSplit = computed(() => splitMode.value !== "none");
const layoutCls = computed(() =>
  splitMode.value === "columns"
    ? "grid h-full min-h-0 grid-cols-2 gap-1"
    : splitMode.value === "rows"
      ? "grid h-full min-h-0 grid-rows-2 gap-1"
      : "relative h-full min-h-0 w-full",
);

/** 右侧树：是否在当前可见分屏中 */
function inView(id: string): boolean {
  return visibleSessions.value.some((item) => item.id === id);
}

function treeStatus(item: TerminalSessionInfo): { label: string; tone: string } {
  if (item.id === activeId.value) {
    return { label: t("shell.active"), tone: "text-[var(--color-accent)]" };
  }
  if (isSplit.value && inView(item.id)) {
    return { label: splitMode.value === "columns" ? t("shell.splitColumns") : t("shell.splitRows"), tone: "text-[var(--color-ok)]" };
  }
  return { label: "", tone: "" };
}

function setRenameInput(el: unknown) {
  // Input 是封装组件，函数 ref 收到的是组件实例（expose focus/blur/select）
  renameInputEl.value = (el as InstanceType<typeof Input> | null) ?? null;
}

/** 右键菜单打开瞬间抓取该 pane 的选中文字；空选中 → 菜单项禁用 */
const menuSelection = ref("");

function captureSelection(id: string) {
  menuSelection.value = entries.get(id)?.term.getSelection() || "";
}

/** 选中内容插入对话输入框光标处（复用浏览器标注的 composer 插入通道） */
function insertSelectionToChat() {
  const text = menuSelection.value.trim();
  menuSelection.value = "";
  if (!text) {
    return;
  }
  chatStore.insertAtComposerCaret(text);
}

onMounted(async () => {
  unbind = terminalStore.bindEvents();
  await terminalStore.loadFont();
  const zen = window.vela;
  if (zen?.terminal) {
    ipcDataOff = zen.terminal.onData((event) => {
      entries.get(event.sessionId)?.term.write(event.data);
    });
  }
  startResizeObserver();
  await nextTick();
  // 首个终端统一走 ensureForWorkspace（与打开面板的调用去重），避免一次创建两个
  await terminalStore.ensureForWorkspace();
  await mountVisible();
});

onBeforeUnmount(() => {
  ipcDataOff?.();
  unbind?.();
});

function beginRename(id: string) {
  renamingId.value = id;
  renameDraft.value = terminalStore.names[id] || terminalStore.displayName(id);
  void nextTick(() => renameInputEl.value?.focus());
}

function commitRename() {
  const id = renamingId.value;
  if (id) {
    terminalStore.rename(id, renameDraft.value);
  }
  renamingId.value = "";
}

function cancelRename() {
  renamingId.value = "";
}

async function onCreateTerminal() {
  await terminalStore.start();
  await mountVisible();
}

async function onCloseSession(id: string) {
  disposeEntry(id);
  await terminalStore.close(id);
  await mountVisible();
}

function onSelectSession(id: string) {
  terminalStore.setActive(id);
}

async function onSplit(direction: "columns" | "rows") {
  await terminalStore.split(direction);
  await mountVisible();
}

function onUnsplit() {
  terminalStore.unsplit();
  void mountVisible();
}

async function restart() {
  const id = activeId.value;
  if (id) {
    disposeEntry(id);
  }
  await terminalStore.restart();
  await mountVisible();
  const next = activeId.value ? entries.get(activeId.value) : null;
  next?.term.focus();
}

async function openExternal() {
  const result = await terminalStore.openExternal();
  if (!result.ok && result.error) {
    terminalStore.$patch({ error: result.error });
  }
}
</script>

<template>
  <!-- 与上方工作区同属一张卡片：分隔交给分栏手柄与阴影，不重复画边框 -->
  <div class="terminal-frame flex h-full min-h-0 bg-[var(--color-bg)]">
    <!-- 主区：终端分屏，只保留功能画面 -->
    <div class="relative flex min-h-0 min-w-0 flex-1 flex-col px-1 py-1">
      <div
        v-if="error"
        role="alert"
        class="mb-1 max-h-[35%] overflow-auto px-2 [overflow-wrap:anywhere] font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-err)]"
      >
        {{ error }}
      </div>
      <div class="min-h-0 flex-1">
        <div :class="layoutCls" class="h-full">
          <ContextMenu
            v-for="item in visibleSessions"
            :key="item.id"
            @update:open="(open) => open && captureSelection(item.id)"
          >
            <ContextMenuTrigger as-child>
              <div
                :ref="(el) => setHostRef(item.id, el)"
                class="min-h-0 min-w-0 border border-[var(--color-line-soft)]"
                :class="isSplit ? 'relative h-full w-full rounded-[var(--radius-sm)]' : 'absolute inset-0'"
                @mousedown="onSelectSession(item.id)"
              />
            </ContextMenuTrigger>
            <ContextMenuContent class="min-w-44">
              <ContextMenuItem :disabled="!menuSelection" @select="insertSelectionToChat">
                {{ t("shell.insertSelectionToChat") }}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        </div>
      </div>
    </div>

    <!-- 右侧管理条：操作 + 终端状态树（VS Code 式） -->
    <aside
      class="flex w-[172px] flex-none flex-col border-l border-[var(--color-line)] bg-[var(--color-side)]"
      :aria-label="t('shell.terminalManage')"
    >
      <div class="flex flex-none items-center gap-0.5 px-1.5 py-1.5">
        <Button
          variant="ghost"
          size="icon-xs"
          :title="t('shell.newTerminal')"
          :aria-label="t('shell.newTerminal')"
          @click="onCreateTerminal"
        >
          <Plus />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          :title="t('shell.splitColumns')"
          :aria-label="t('shell.splitColumns')"
          :disabled="isSplit && splitMode === 'columns'"
          @click="onSplit('columns')"
        >
          <Columns2 />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          :title="t('shell.splitRows')"
          :aria-label="t('shell.splitRows')"
          :disabled="isSplit && splitMode === 'rows'"
          @click="onSplit('rows')"
        >
          <Rows2 />
        </Button>
        <Button
          v-if="isSplit"
          variant="ghost"
          size="icon-xs"
          :title="t('shell.unsplit')"
          :aria-label="t('shell.unsplit')"
          @click="onUnsplit"
        >
          <SquareTerminal />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          :title="t('shell.restartTerminal')"
          :aria-label="t('shell.restartTerminal')"
          class="ml-auto"
          @click="restart"
        >
          <RefreshCw />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          :title="t('shell.openInSystemTerminal')"
          :aria-label="t('shell.openInSystemTerminal')"
          @click="openExternal"
        >
          <ExternalLink />
        </Button>
      </div>

      <div
        class="session-count flex-none px-2.5 pb-1 text-[10px] tracking-wide text-[var(--color-dim)]"
      >
        {{ t("shell.terminalsCount", { n: sessions.length }) }}<span v-if="isSplit"> · {{ splitMode === "columns" ? t("shell.splitColumnsShort") : t("shell.splitRowsShort") }}</span>
      </div>

      <div ref="sessionList" class="session-list min-h-0 flex-1 overflow-y-auto px-1 pb-1">
        <div
          v-for="(item, index) in sessions"
          :key="item.id"
          class="group/term flex h-7 items-center gap-1 rounded-[var(--radius-sm)] px-1.5 transition-colors"
          :class="
            item.id === activeId
              ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
              : inView(item.id)
                ? 'text-[var(--color-txt)]'
                : 'text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]'
          "
        >
          <!-- 分屏中的 pane 指示 -->
          <span
            class="h-3.5 w-0.5 flex-none rounded-full"
            :class="
              item.id === activeId
                ? 'bg-[var(--color-accent)]'
                : isSplit && inView(item.id)
                  ? 'bg-[var(--color-ok)]'
                  : 'bg-transparent'
            "
            aria-hidden="true"
          />
          <SquareTerminal class="size-3.5 flex-none" aria-hidden="true" />

          <Button
            v-if="renamingId !== item.id"
            variant="ghost"
            class="h-auto min-w-0 flex-1 justify-start rounded-none px-0 text-left font-normal text-[12px] md:text-[12px] hover:bg-transparent dark:hover:bg-transparent hover:text-inherit"
            :aria-pressed="activeId === item.id"
            :title="terminalStore.displayName(item.id, index) + ' · ' + item.cwd"
            @click="onSelectSession(item.id)"
            @dblclick="beginRename(item.id)"
          >
            <span class="truncate">{{ terminalStore.displayName(item.id, index) }}</span>
          </Button>
          <Input
            v-else
            :ref="(el) => setRenameInput(el)"
            v-model="renameDraft"
            variant="ghost"
            class="min-w-0 flex-1 text-[12px] md:text-[12px] text-[var(--color-txt)]"
            :aria-label="t('shell.renameTerminal')"
            @keydown.enter="!$event.isComposing && commitRename()"
            @keydown.esc="cancelRename"
            @blur="commitRename"
          />

          <span
            v-if="treeStatus(item).label"
            class="flex-none text-[10px]"
            :class="treeStatus(item).tone"
            :title="treeStatus(item).label"
          >
            {{ treeStatus(item).label }}
          </span>

          <Button
            variant="ghost"
            size="icon-sm"
            class="size-5! flex-none rounded-[4px]! opacity-0 text-[var(--color-dim)] group-hover/term:opacity-100 focus-visible:opacity-100 focus-visible:text-[var(--color-txt-strong)] hover:text-[var(--color-del)]"
            :aria-label="t('shell.closeTerminalAria', { name: terminalStore.displayName(item.id, index) })"
            :title="t('shell.closeTerminal')"
            @click.stop="onCloseSession(item.id)"
          >
            <X class="size-3" />
          </Button>
        </div>

        <div
          v-if="!sessions.length"
          class="px-2 py-3 text-[11px] text-[var(--color-dim)]"
        >
          {{ t("shell.noTerminals") }}
        </div>
      </div>
    </aside>
  </div>
</template>

<style scoped>
/* 窄栏下将终端清单移到命令区下方，保留可用列数和键盘切换。 */
@container terminal-panel (max-width: 560px) {
  .terminal-frame { flex-direction: column; }
  .terminal-frame aside {
    width: 100%;
    flex-direction: row;
    align-items: center;
    border-left: 0;
    border-top: 1px solid var(--color-line);
  }
  .session-count { display: none; }
  .session-list {
    display: flex;
    min-width: 0;
    overflow: auto hidden;
    padding-bottom: 0;
    scrollbar-width: thin;
  }
  .session-list > div { flex: none; width: min(100%, 172px); }
}
</style>
