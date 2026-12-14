<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
  import { IconChevronDown as ChevronDown, IconCopy as Copy, IconExternalLink as ExternalLink, IconFolder as Folder, IconFolderCog as FolderCog, IconWorld as Globe, IconListCheck as ListChecks, IconPencil as Pencil, IconTerminal2 as SquareTerminal, IconTrash as Trash2 } from "@tabler/icons-vue";
  import { storeToRefs } from "pinia";
  import { computed, ref } from "vue";
  import { useI18n } from "vue-i18n";

  import { useWorkbenchPageStore } from "@/stores/workbench-page";
  import SessionRow from "@/components/sidebar/SessionRow.vue";
  import SidebarActionIcon from "@/components/sidebar/SidebarActionIcon.vue";
  import DangerIconButton from "@/components/base/DangerIconButton.vue";
  import { Button } from "@/components/ui/button";
  import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuTrigger,
  } from "@/components/ui/context-menu";
  import { useAgentServicesStore } from "@/stores/agent-services";
  import { useSessionStatusStore } from "@/stores/session-status";
  import { useWorkspaceStore } from "@/stores/workspace";

  import type { SessionRecord, WorkspaceGroup } from "@vela/shared";

  const props = defineProps<{
    group: WorkspaceGroup;
    /** 已过滤并排序的全量会话 */
    sessions: SessionRecord[];
    /** 组折叠开关（false = 只显示组头行） */
    open: boolean;
    /** 展开显示全部会话（false = 截断 + 渐隐） */
    expanded: boolean;
    activeSessionId: string | null;
    /** 「在文件管理器中显示」按平台文案 */
    showInFolderLabel: string;
    /** 头部形态：zone = 区块头（图标盒 + 加粗标题，如公共区）；group = 工作区目录行（折叠箭头 + 目录名） */
    variant?: "zone" | "group";
  }>();

  const emit = defineEmits<{
    toggle: [];
    "toggle-expand": [];
    "new-session": [];
    open: [session: SessionRecord];
    pin: [session: SessionRecord];
    /** 行尾「更多」：交给父级在按钮下方打开会话菜单 */
    more: [session: SessionRecord, anchor: HTMLElement];
    /** 行右键：同一菜单，坐标来自光标 */
    menu: [session: SessionRecord, x: number, y: number];
    /** 悬停 / 键盘聚焦详情卡（null = 收起） */
    peek: [session: SessionRecord, el: HTMLElement | null];
    "pin-workspace": [];
    rename: [];
    "copy-path": [];
    "show-in-folder": [];
    "delete-workspace": [];
    /** 批量操作：选中的会话交给父级执行（删除在父级弹确认） */
    batch: [action: "pin" | "unpin" | "archive" | "delete", sessions: SessionRecord[]];
  }>();

  const workbench = useWorkbenchPageStore();
  const workspaceStore = useWorkspaceStore();

  const { t } = useI18n();

  const isCommon = computed(() => props.group.kind === "common");
  /** 区块头形态（公共区组头即区块头，视觉更重） */
  const isZone = computed(() => props.variant === "zone");
  const previewCount = workspaceStore.PREVIEW_COUNT;
  /** 未展开时多渲染 1 条露头，配合渐隐遮罩提示还有更多（批量模式下展示全量） */
  const shownSessions = computed(() =>
    batchMode.value || props.expanded ? props.sessions : props.sessions.slice(0, previewCount + 1),
  );
  const truncated = computed(
    () => !batchMode.value && !props.expanded && props.sessions.length > previewCount,
  );
  const showExpandToggle = computed(
    () => !batchMode.value && props.sessions.length > previewCount,
  );

  // ---------- 折叠态运行反馈 ----------
  /** 行内 spinner 在折叠时不可见：组头补一个汇总指示，避免「会话在跑却看不到」 */
  const sessionStatus = useSessionStatusStore();
  const { byId: statusById } = storeToRefs(sessionStatus);
  const runningCount = computed(() =>
    props.open
      ? 0
      : props.sessions.filter((item) => statusById.value[item.id] === "running").length,
  );
  const { activeSessionCounts } = storeToRefs(useAgentServicesStore());
  const collapsedServiceCount = computed(() =>
    props.open ? 0 : props.sessions.reduce((sum, item) => sum + (activeSessionCounts.value[item.id] ?? 0), 0),
  );
  /** 预览的第六行只露出一角，隐藏服务在展开入口给出汇总，不挪动会话。 */
  const hiddenServiceCount = computed(() =>
    !truncated.value ? 0 : props.sessions.slice(previewCount).reduce(
      (sum, item) => sum + (activeSessionCounts.value[item.id] ?? 0), 0,
    ),
  );

  // ---------- 批量管理模式（本组内多选 → 置顶 / 归档 / 删除） ----------
  /** 批量模式开关：进入后行首出勾选框、点击行切换勾选，不再打开会话 */
  const batchMode = ref(false);
  const selectedIds = ref(new Set<string>());

  const selectedSessions = computed(() =>
    props.sessions.filter((item) => selectedIds.value.has(item.id)),
  );
  const allSelected = computed(
    () => props.sessions.length > 0 && props.sessions.every((item) => selectedIds.value.has(item.id)),
  );
  /** 选中项已全部置顶时按钮翻转为「取消置顶」，否则置顶 */
  const pinAction = computed<"pin" | "unpin">(() =>
    selectedSessions.value.length > 0 &&
    selectedSessions.value.every((item) => item.pinned)
      ? "unpin"
      : "pin",
  );

  function enterBatch() {
    if (!props.sessions.length) {
      return;
    }
    selectedIds.value = new Set();
    batchMode.value = true;
  }

  function exitBatch() {
    batchMode.value = false;
    selectedIds.value = new Set();
  }

  function toggleSelect(session: SessionRecord) {
    const next = new Set(selectedIds.value);
    if (next.has(session.id)) {
      next.delete(session.id);
    } else {
      next.add(session.id);
    }
    selectedIds.value = next;
  }

  function toggleSelectAll() {
    selectedIds.value = allSelected.value
      ? new Set()
      : new Set(props.sessions.map((item) => item.id));
  }

  /** 执行批量动作后退出模式；删除的二次确认由父级（AppSidebar）负责 */
  function runBatch(action: "pin" | "unpin" | "archive" | "delete") {
    const selected = selectedSessions.value;
    if (!selected.length) {
      return;
    }
    exitBatch();
    emit("batch", action, selected);
  }
</script>

<template>
  <div class="session-group px-2 pb-0.5">
    <ContextMenu>
      <ContextMenuTrigger as-child>
        <div
          class="group/row relative flex h-8 items-center rounded-[var(--radius-sm)] pr-1 text-[var(--color-side-item)] transition-colors duration-[var(--motion-fast)] hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt-strong)]"
          :class="[isZone ? 'gap-2' : '', isCommon ? 'hover:pr-[52px] focus-within:pr-[52px]' : 'hover:pr-[124px] focus-within:pr-[124px]']">
          <Button variant="ghost"
            class="h-full flex min-w-0 flex-1 items-center gap-1.5 px-1 text-left text-[12px] font-normal hover:bg-transparent dark:hover:bg-transparent aria-expanded:bg-transparent aria-expanded:text-inherit"
            :class="isZone ? 'gap-2 px-1.5' : ''" :aria-expanded="open" :aria-label="group.name"
            @click="emit('toggle')">
            <!-- 区块头形态：图标盒 + 加粗标题（公共区组头即区块头） -->
            <template v-if="isZone">
              <span class="flex size-5 flex-none items-center justify-center rounded-md bg-[var(--color-side-hover)]"
                aria-hidden="true">
                <Globe class="size-4 text-[var(--color-mut)]" />
              </span>
              <span class="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--color-txt-strong)]">
                {{ group.name }}
              </span>
            </template>
            <!-- 分组形态：折叠箭头 + 目录名 -->
            <template v-else>
              <ChevronDown
                class="size-3 flex-none text-[var(--color-dim)] transition-transform duration-[var(--motion-fast)]"
                :class="open ? '' : '-rotate-90'" aria-hidden="true" />
              <Folder class="size-3.5 flex-none text-[var(--color-dim)]" aria-hidden="true" />
              <span class="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--color-mut)]" :title="group.name">{{ group.name }}</span>
            </template>
          </Button>
          <Tag size="compact" variant="secondary" v-if="collapsedServiceCount > 0"
            class="bg-[var(--color-side-chip)] text-[var(--color-accent)] group-hover/row:hidden group-focus-within/row:hidden"
            :title="t('sidebar.collapsedTerminalServices', { n: collapsedServiceCount })"
            :aria-label="t('sidebar.collapsedTerminalServices', { n: collapsedServiceCount })" role="status">
            <template #icon>
              <SquareTerminal aria-hidden="true" />
            </template>
            <span v-if="collapsedServiceCount > 1" class="font-[family-name:var(--font-mono)]">{{ collapsedServiceCount }}</span>
          </Tag>
          <!-- 悬浮快捷操作：图标按钮 hover 只提亮图标不出底色，键盘聚焦时保持可见 -->
          <div
            data-group-actions class="invisible absolute inset-y-0 right-1 flex items-center group-hover/row:visible group-focus-within/row:visible">
            <Button variant="ghost" size="icon-sm"
              class="size-6 text-[var(--color-dim)] hover:text-[var(--color-txt-strong)] dark:hover:text-[var(--color-txt-strong)]"
              :aria-label="t('sidebar.newSession')" :title="t('sidebar.newSession')" @click.stop="emit('new-session')">
              <SidebarActionIcon name="add" />
            </Button>
            <Button v-if="sessions.length" variant="ghost" size="icon-sm"
              class="size-6 text-[var(--color-dim)] hover:text-[var(--color-txt-strong)] dark:hover:text-[var(--color-txt-strong)]"
              :aria-label="t('sidebar.batchManage')" :title="t('sidebar.batchManage')" @click.stop="enterBatch()">
              <ListChecks class="size-4" aria-hidden="true" />
            </Button>
            <template v-if="!isCommon">
              <!-- 工作区管理常驻入口：不再只藏在右键菜单里 -->
              <Button variant="ghost" size="icon-sm" data-testid="workspace-manage"
                class="size-6 text-[var(--color-dim)] hover:text-[var(--color-txt-strong)] dark:hover:text-[var(--color-txt-strong)]"
                :aria-label="t('workspaceManagement.manage')" :title="t('workspaceManagement.manage')"
                @click.stop="workbench.openWorkspace(group.id)">
                <FolderCog class="size-4" aria-hidden="true" />
              </Button>
              <Button variant="ghost" size="icon-sm"
                class="size-6 text-[var(--color-del)] hover:text-[var(--color-danger-fg)] dark:hover:text-[var(--color-danger-fg)]"
                :aria-label="t('sidebar.deleteWorkspace')" :title="t('sidebar.deleteWorkspace')" @click.stop="emit('delete-workspace')">
                <Trash2 class="size-4" aria-hidden="true" />
              </Button>
            </template>
            <button v-if="!isCommon" type="button"
              class="flex size-6 flex-none items-center justify-center rounded-[var(--radius-sm)] text-[var(--color-dim)] hover:text-[var(--color-txt-strong)]"
              :aria-label="group.pinned ? t('sidebar.unpin') : t('sidebar.pin')" :title="group.pinned ? t('sidebar.unpin') : t('sidebar.pin')"
              @click.stop="emit('pin-workspace')">
              <SidebarActionIcon name="pin" :class="group.pinned ? '-rotate-45 text-[var(--color-accent)]' : ''" />
            </button>
          </div>
          <span v-if="group.pinned" class="flex size-6 flex-none items-center justify-center text-[var(--color-accent)] group-hover/row:hidden group-focus-within/row:hidden" :title="t('sidebar.unpin')" :aria-label="t('sidebar.unpin')" role="img">
            <SidebarActionIcon name="pin" class="-rotate-45" />
          </span>
          <!-- 区块头形态：尾部折叠箭头（可折叠的可见提示） -->
          <ChevronDown v-if="isZone"
            class="mr-1 size-3 flex-none text-[var(--color-dim)] transition-transform duration-[var(--motion-fast)]"
            :class="open ? '' : '-rotate-90'" aria-hidden="true" />
          <!-- 运行汇总最后排列；悬浮和聚焦时与操作工具栏互斥。 -->
          <span v-if="runningCount"
            class="flex flex-none items-center gap-1 text-[var(--color-accent)] group-hover/row:hidden group-focus-within/row:hidden"
            :title="t('sidebar.collapsedRunning', { n: runningCount })"
            :aria-label="t('sidebar.collapsedRunning', { n: runningCount })" role="status">
            <SidebarActionIcon name="loading" />
            <Tag v-if="runningCount > 1" size="compact" variant="secondary">{{ runningCount }}</Tag>
          </span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent class="text-[12px]">
        <ContextMenuItem @select="emit('new-session')">
          <SidebarActionIcon name="add" class="text-[var(--color-mut)]" />
          {{ t("sidebar.newSession") }}
        </ContextMenuItem>
        <ContextMenuItem v-if="sessions.length" @select="enterBatch()">
          <ListChecks class="size-3.5 text-[var(--color-mut)]" aria-hidden="true" />
          {{ t("sidebar.batchManage") }}
        </ContextMenuItem>
        <template v-if="!isCommon">
          <ContextMenuSeparator />
          <ContextMenuItem @select="emit('pin-workspace')">
            <SidebarActionIcon :name="group.pinned ? 'unpin' : 'pin'" class="text-[var(--color-mut)]" />
            {{ group.pinned ? t("sidebar.unpin") : t("sidebar.pin") }}
          </ContextMenuItem>
          <ContextMenuItem @select="emit('rename')">
            <Pencil class="size-3.5 text-[var(--color-mut)]" aria-hidden="true" />
            {{ t("sidebar.rename") }}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem @select="emit('copy-path')">
            <Copy class="size-3.5 text-[var(--color-mut)]" aria-hidden="true" />
            {{ t("sidebar.copyPath") }}
          </ContextMenuItem>
          <ContextMenuItem @select="emit('show-in-folder')">
            <ExternalLink class="size-3.5 text-[var(--color-mut)]" aria-hidden="true" />
            {{ showInFolderLabel }}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem @select="workbench.openWorkspace(group.id)">
            <Folder class="size-3.5 text-[var(--color-mut)]" aria-hidden="true" />
            {{ t("workspaceManagement.manage") }}
          </ContextMenuItem>
          <ContextMenuItem variant="destructive" @select="emit('delete-workspace')">
            <Trash2 class="size-3.5" aria-hidden="true" />
            {{ t("sidebar.deleteWorkspace") }}
          </ContextMenuItem>
        </template>
      </ContextMenuContent>
    </ContextMenu>

    <div v-if="open && sessions.length" class="mt-0.5">
      <!-- 批量管理操作条：计数 + 全选 + 置顶/归档/删除 + 退出 -->
      <div v-if="batchMode"
        class="mb-1 flex flex-wrap items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-side-hover)] px-1.5 py-1"
        :class="isZone ? 'ml-3' : 'ml-5'" role="toolbar" :aria-label="t('sidebar.batchManage')">
        <span class="min-w-0 basis-full truncate text-[11px] text-[var(--color-mut)]">
          {{ selectedSessions.length ? t("sidebar.batchSelectedCount", { n: selectedSessions.length }) : t("sidebar.batchNoneSelected") }}
        </span>
        <Button variant="ghost" size="xs" class="h-6 flex-none px-1.5 text-[11px]" @click="toggleSelectAll">
          {{ allSelected ? t("sidebar.collapse") : t("sidebar.batchSelectAll") }}
        </Button>
        <Button variant="ghost" size="xs" class="h-6 flex-none px-1.5 text-[11px]" :disabled="!selectedSessions.length"
          @click="runBatch(pinAction)">
          {{ pinAction === "unpin" ? t("sidebar.batchUnpin") : t("sidebar.batchPin") }}
        </Button>
        <Button variant="ghost" size="xs" class="h-6 flex-none px-1.5 text-[11px]" :disabled="!selectedSessions.length"
          @click="runBatch('archive')">
          {{ t("sidebar.batchArchive") }}
        </Button>
        <DangerIconButton class="flex-none" :label="t('sidebar.batchDelete')" :disabled="!selectedSessions.length"
          @click="runBatch('delete')">
          <Trash2 class="size-[13px] shrink-0" />
        </DangerIconButton>
        <Button variant="ghost" size="xs" class="h-6 flex-none px-1.5 text-[11px]" @click="exitBatch">
          {{ t("sidebar.batchExit") }}
        </Button>
      </div>
      <div class="flex flex-col gap-0.5" :class="[isZone ? 'pl-1' : 'pl-2', truncated && 'session-list-fade']">
        <SessionRow v-for="session in shownSessions" :key="session.id" :session="session"
          :active="activeSessionId === session.id" :batch-mode="batchMode"
          :selected="selectedIds.has(session.id)" @open="emit('open', session)" @pin="emit('pin', session)"
          @more="(anchor) => emit('more', session, anchor)"
          @menu="(x, y) => emit('menu', session, x, y)"
          @peek="(el) => emit('peek', session, el)"
          @toggle-select="toggleSelect(session)" />
      </div>
      <div v-if="showExpandToggle" class="flex justify-center pr-10 pt-0.5">
        <Button variant="ghost"
          class="h-7 px-2 text-[11px] font-normal text-[var(--color-dim)] hover:bg-transparent hover:text-[var(--color-mut)] dark:hover:bg-transparent"
          @click="emit('toggle-expand')">
          {{ expanded ? t("sidebar.collapse") : t("sidebar.showMore") }}
          <span v-if="hiddenServiceCount > 0" class="ml-1 flex items-center gap-0.5 text-[var(--color-accent)]"
            :title="t('sidebar.collapsedTerminalServices', { n: hiddenServiceCount })"
            :aria-label="t('sidebar.collapsedTerminalServices', { n: hiddenServiceCount })" role="status">
            <SquareTerminal class="size-3" aria-hidden="true" />
            {{ hiddenServiceCount }}
          </span>
        </Button>
      </div>
    </div>
  </div>
</template>

<style scoped>

  /* 截断态：5 行 + 第 6 行露头 12px，底部渐隐提示还有更多 */
  .session-list-fade {
    max-height: calc(32px * 5 + 2px * 5 + 12px);
    overflow: hidden;
    mask-image: linear-gradient(to bottom, var(--color-side) calc(100% - 26px), transparent);
    -webkit-mask-image: linear-gradient(to bottom, var(--color-side) calc(100% - 26px), transparent);
  }
</style>

<style scoped>
.session-group { container: sessions / inline-size; }
@container sessions (max-width: 208px) {
  .session-group :deep(.session-time) { display: none; }
}
</style>
