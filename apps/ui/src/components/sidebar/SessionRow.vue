<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { IconPlugConnected as Server } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { relativeTimeLabel } from "@/lib/relative-time";
import { classes } from "rattail";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import SidebarActionIcon from "@/components/sidebar/SidebarActionIcon.vue";
import { useAgentServicesStore } from "@/stores/agent-services";
import { useSessionStatusStore } from "@/stores/session-status";

import type { SessionRuntimeStatus } from "@/stores/session-status";
import type { SessionRecord } from "@vela/shared";

const props = defineProps<{
  session: SessionRecord;
  active: boolean;
  /** 批量管理模式：行首显示勾选框，点击行不再打开会话而是切换勾选 */
  batchMode?: boolean;
  /** 批量模式下的勾选态 */
  selected?: boolean;
}>();

const emit = defineEmits<{
  open: [];
  pin: [];
  "toggle-select": [];
  /** 「更多」按钮：交给父级定位会话菜单 */
  more: [anchor: HTMLElement];
  /** 右键：交给父级在光标处打开同一个会话菜单 */
  menu: [x: number, y: number];
  /** 悬停 / 键盘聚焦：el = null 表示离开（收起详情卡） */
  peek: [el: HTMLElement | null];
}>();

const sessionStatus = useSessionStatusStore();
const { byId } = storeToRefs(sessionStatus);
const { activeSessionCounts } = storeToRefs(useAgentServicesStore());

const { t } = useI18n();

const runtimeStatus = computed<SessionRuntimeStatus>(() => byId.value[props.session.id] ?? "idle");
const running = computed(() => runtimeStatus.value === "running");
const needsAction = computed(() => runtimeStatus.value === "needs_action");
const activeServiceCount = computed(() => activeSessionCounts.value[props.session.id] ?? 0);

/** 结果未读圆点：会话完成/失败且尚未重新打开；停留在当前会话时不展示 */
const showResultDot = computed(
  () => !props.active && !running.value && !needsAction.value && sessionStatus.hasUnseenResult(props.session.id),
);
const resultDotCls = computed(() =>
  runtimeStatus.value === "error" ? "bg-[var(--color-del)]" : "bg-[var(--color-ok)]",
);
const resultDotLabel = computed(() =>
  runtimeStatus.value === "error" ? t("sidebar.lastRunFailed") : t("sidebar.lastRunDone"),
);

/**
 * 单行标题，未读结果保留行首点；运行状态在最右侧，hover / focus 时让位给置顶和更多。
 * 隐藏操作绝对定位，不预留两个按钮的宽度；聚焦标题即可用 Tab 继续操作。
 * 注意必须是 computed：普通 const 只在 setup 时求值一次，切换会话后高亮不会跟随。
 */
const rowCls = computed(() =>
  classes(
    "group/session relative flex h-9 w-full items-center rounded-[var(--radius-sm)] pr-1.5 pl-2 text-left text-[13px] transition-colors duration-[var(--motion-fast)]",
    [!props.active, "text-[var(--color-side-item)]"],
    [
      !props.active,
      "hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt)]",
    ],
    [
      props.active,
      "bg-[var(--color-side-active)] text-[var(--color-accent)] font-medium shadow-[0_1px_3px_var(--color-line)]",
    ],
    [needsAction.value, "text-[var(--color-txt-strong)]"],
    [props.batchMode && props.selected, "bg-[var(--color-side-sel)]"],
    [!props.batchMode, "hover:pr-[52px] focus-within:pr-[52px]"],
  ),
);

const titleCls = computed(() =>
  classes("block min-w-0 flex-1 truncate", [
    !props.active && props.session.archived,
    "text-[var(--color-dim)]",
  ]),
);

/** 行首状态点：固定 12px 槽位，没有状态时留空，标题始终对齐 */
const leadCls = "flex size-3 flex-none items-center justify-center";

const tailBtnCls = "flex size-6 flex-none items-center justify-center rounded-[var(--radius-sm)] text-[var(--color-mut)] hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt-strong)] focus-visible:bg-[var(--color-side-hover)]";

function onMore(event: MouseEvent) {
  emit("more", event.currentTarget as HTMLElement);
}

function onContextMenu(event: MouseEvent) {
  emit("menu", event.clientX, event.clientY);
}

function onPeek(event: Event) {
  emit("peek", event.currentTarget as HTMLElement);
}
</script>

<template>
  <div :class="rowCls" :aria-current="active && !batchMode ? 'true' : undefined"
    :data-session-id="session.id" @click="batchMode ? emit('toggle-select') : undefined"
    @mouseenter="onPeek" @mouseleave="emit('peek', null)" @focusin="onPeek" @focusout="emit('peek', null)"
    @contextmenu.prevent.stop="onContextMenu">
    <!-- 批量模式：行首勾选框（点击行任意位置即切换，勾选行加选中底色） -->
    <Checkbox
      v-if="batchMode"
      :model-value="selected"
      class="mr-1.5 ml-0.5 flex-none"
      :aria-label="t('sidebar.batchSelectedCount', { n: 1 })"
      @click.stop
      @update:model-value="emit('toggle-select')"
    />

    <span v-if="!batchMode && showResultDot" :class="leadCls"
      :title="resultDotLabel" :aria-label="resultDotLabel" role="status">
      <span class="size-1.5 shrink-0 rounded-full" :class="resultDotCls" aria-hidden="true" />
    </span>
    <span v-if="!batchMode && running" class="sr-only" role="status" :aria-label="t('sidebar.running')">{{ t("sidebar.running") }}</span>

    <Button
      variant="ghost"
      class="h-full flex min-w-0 flex-1 items-center px-0 text-left text-[13px] text-inherit hover:bg-transparent hover:text-inherit dark:hover:bg-transparent"
      :class="active ? 'font-semibold' : 'font-normal'"
      @click.stop="batchMode ? emit('toggle-select') : emit('open')"
    >
      <span :class="titleCls" data-session-title :title="session.title">{{ session.title }}</span>
    </Button>

    <!-- 需要操作：文字 tag 比图标更醒目（askUser 问询 / 工具审批等待） -->
    <Tag size="compact" variant="secondary" v-if="needsAction"
      class="mx-1 bg-[color-mix(in_srgb,var(--color-accent-2)_16%,transparent)] text-[var(--agent-approval)]"
      :title="t('sidebar.awaitingConfirmTitle')" :aria-label="t('sidebar.pendingConfirm')" role="status">
      {{ t("sidebar.pendingConfirm") }}
    </Tag>

    <div v-if="!batchMode" data-session-default-tail class="flex flex-none items-center group-hover/session:hidden group-focus-within/session:hidden">
      <span v-if="!running && !needsAction && !session.pinned && !activeServiceCount && session.updatedAt"
        class="session-time ml-1 max-w-[68px] truncate text-[11px] font-normal text-[var(--color-dim)] tabular-nums">
        {{ relativeTimeLabel(session.updatedAt, t) }}
      </span>
      <span v-if="activeServiceCount > 0" class="flex size-6 flex-none items-center justify-center text-[var(--color-accent)]"
        :title="t('sidebar.activeTerminalServices', { n: activeServiceCount })"
        :aria-label="t('sidebar.activeTerminalServices', { n: activeServiceCount })" role="status">
        <Server class="size-4 shrink-0" aria-hidden="true" />
      </span>
      <span v-if="session.pinned" class="flex size-6 flex-none items-center justify-center text-[var(--color-accent)]"
        :title="t('sidebar.unpin')" :aria-label="t('sidebar.unpin')" role="img">
        <SidebarActionIcon name="pin" class="-rotate-45" />
      </span>
      <span v-if="running" data-session-running class="flex size-6 flex-none items-center justify-center text-[var(--color-accent)]" aria-hidden="true">
        <SidebarActionIcon name="loading" />
      </span>
    </div>
    <div v-if="!batchMode" data-session-actions class="invisible absolute inset-y-0 right-1 flex items-center group-hover/session:visible group-focus-within/session:visible">
      <button type="button" :class="tailBtnCls"
        :aria-label="session.pinned ? t('sidebar.unpin') : t('sidebar.pin')"
        :title="session.pinned ? t('sidebar.unpin') : t('sidebar.pin')"
        :data-pinned="session.pinned || undefined" @click.stop="emit('pin')">
        <SidebarActionIcon name="pin" :class="session.pinned ? '-rotate-45 text-[var(--color-accent)]' : ''" />
      </button>
      <button type="button" :class="tailBtnCls" :aria-label="t('sidebar.moreActions')" :title="t('sidebar.moreActions')" aria-haspopup="menu" @click.stop="onMore">
        <SidebarActionIcon name="more" />
      </button>
    </div>
  </div>
</template>
