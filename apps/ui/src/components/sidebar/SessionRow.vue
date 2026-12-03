<script setup lang="ts">
import {
  IconAlertTriangle as AlertTriangle,
  IconDots as Ellipsis,
  IconLoader2 as LoaderCircle,
  IconMessage2 as Message,
  IconPin as Pin,
  IconPlugConnected as Server,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { classes } from "rattail";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { relativeTimeLabel } from "@/lib/relative-time";
import { useAgentServicesStore } from "@/stores/agent-services";
import { useSessionStatusStore } from "@/stores/session-status";

import type { SessionRuntimeStatus } from "@/stores/session-status";
import type { SessionRecord } from "@zen/shared";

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
  () =>
    !props.active &&
    !running.value &&
    !needsAction.value &&
    sessionStatus.hasUnseenResult(props.session.id),
);
const resultDotCls = computed(() =>
  runtimeStatus.value === "error" ? "bg-[var(--color-del)]" : "bg-[var(--color-ok)]",
);
const resultDotLabel = computed(() =>
  runtimeStatus.value === "error" ? t("sidebar.lastRunFailed") : t("sidebar.lastRunDone"),
);

/**
 * 第二行元信息（对齐 Antumi）：状态 · 最后活动时间。
 * 状态只取真实运行态（运行中 / 待确认 / 上次结果未读），没有就留空；时间来自会话 updatedAt。
 */
const statusText = computed(() => {
  if (running.value) return t("sidebar.running");
  if (needsAction.value) return t("sidebar.pendingConfirm");
  if (showResultDot.value) return resultDotLabel.value;
  return "";
});
const metaText = computed(() =>
  [statusText.value, relativeTimeLabel(props.session.updatedAt || props.session.createdAt, t)]
    .filter(Boolean)
    .join(" · "),
);

/**
 * 行结构（对齐 Antumi）：行首状态/会话图标 + 两行正文（标题 / 状态 · 时间），行尾置顶与「更多」。
 * 当前选中行常显行尾操作，其余行悬停或键盘聚焦时显现。
 * 注意必须是 computed：普通 const 只在 setup 时求值一次，切换会话后高亮不会跟随。
 */
const rowCls = computed(() =>
  classes(
    "group/session relative flex h-10 w-full items-center gap-1 rounded-[var(--radius-sm)] pr-1 pl-1 text-left text-[13px] transition-colors duration-[var(--motion-fast)]",
    "text-[var(--color-side-item)]",
    [
      !props.active,
      "hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt)]",
    ],
    [
      props.active,
      "bg-[var(--color-side-sel)] text-[var(--color-txt-strong)] font-medium",
    ],
    [needsAction.value, "text-[var(--color-txt-strong)]"],
    [props.batchMode && props.selected, "bg-[var(--color-side-sel)]"],
  ),
);

const titleCls = computed(() =>
  classes("block min-w-0 flex-1 truncate", [
    !props.active && props.session.archived,
    "text-[var(--color-dim)]",
  ]),
);

/** 行首图标槽：固定 14px 宽度，图标与标题首行居中对齐 */
const leadCls = "mt-[5px] flex size-3.5 flex-none items-center justify-center self-start";

const tailBtnCls = classes(
  "flex size-5 flex-none items-center justify-center rounded-[var(--radius-sm)] text-[var(--color-mut)]",
  "transition-opacity duration-[var(--motion-fast)] hover:text-[var(--color-txt-strong)]",
  "focus-visible:opacity-100 group-hover/session:opacity-100",
);

/** 置顶按钮：置顶时常显，未置顶时 hover / 聚焦才浮现 */
const pinBtnCls = computed(() => `${tailBtnCls} ${props.session.pinned ? "opacity-100" : "opacity-0"}`);
/** 「更多」按钮：当前选中行常显，其余 hover / 聚焦时显现 */
const moreBtnCls = computed(() => `${tailBtnCls} ${props.active ? "opacity-100" : "opacity-0"}`);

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

    <!-- 行首图标：运行中转圈 / 待确认 / 完成未读圆点 / 普通会话图标（读屏只播报真实状态） -->
    <span v-if="!batchMode" :class="leadCls"
      :title="running || needsAction || showResultDot ? statusText : undefined"
      :aria-label="running || needsAction || showResultDot ? statusText : undefined"
      :role="running || needsAction || showResultDot ? 'status' : undefined">
      <LoaderCircle v-if="running" class="size-3 shrink-0 animate-spin text-[var(--color-accent)]" aria-hidden="true" />
      <AlertTriangle v-else-if="needsAction" class="size-3 shrink-0 text-[var(--color-accent-2)]" aria-hidden="true" />
      <span v-else-if="showResultDot" class="size-1.5 shrink-0 rounded-full" :class="resultDotCls" aria-hidden="true" />
      <Message v-else class="size-3.5 shrink-0 text-[var(--color-dim)]" aria-hidden="true" />
    </span>

    <Button
      variant="ghost"
      class="flex h-full min-w-0 flex-1 flex-col items-stretch justify-center gap-0.5 px-0 text-left font-normal hover:bg-transparent dark:hover:bg-transparent"
      @click.stop="batchMode ? emit('toggle-select') : emit('open')"
    >
      <span class="flex w-full min-w-0 items-center gap-1">
        <span :class="titleCls" data-session-title :title="session.title">{{ session.title }}</span>
        <!-- 需要操作：文字 tag 比图标更醒目（askUser 问询 / 工具审批等待） -->
        <span v-if="needsAction"
          class="flex h-4 flex-none items-center rounded-full bg-[color-mix(in_srgb,var(--color-accent-2)_16%,transparent)] px-1.5 text-[10px] leading-none font-medium text-[var(--color-accent-2)]"
          :title="t('sidebar.awaitingConfirmTitle')" :aria-label="t('sidebar.pendingConfirm')" role="status">
          {{ t("sidebar.pendingConfirm") }}
        </span>
      </span>
      <!-- 第二行：状态 · 时间（都来自真实数据，没有就整行不渲染） -->
      <span v-if="metaText" data-session-meta :title="metaText"
        class="block w-full min-w-0 truncate text-[11px] leading-[14px] font-normal text-[var(--color-dim)]">
        {{ metaText }}
      </span>
    </Button>

    <span v-if="activeServiceCount > 0" class="mx-0.5 flex size-4 flex-none items-center justify-center text-[var(--color-accent)]"
      :title="t('sidebar.activeTerminalServices', { n: activeServiceCount })"
      :aria-label="t('sidebar.activeTerminalServices', { n: activeServiceCount })" role="status">
      <Server class="size-3.5 shrink-0" aria-hidden="true" />
    </span>

    <!-- 行尾置顶开关：置顶时常显（accent 斜钉），可直接点击取消；未置顶时 hover 才浮现 -->
    <button v-if="!batchMode" type="button" :class="pinBtnCls"
      :aria-label="session.pinned ? t('sidebar.unpin') : t('sidebar.pin')"
      :title="session.pinned ? t('sidebar.unpin') : t('sidebar.pin')"
      :data-pinned="session.pinned || undefined"
      @click.stop="emit('pin')">
      <Pin class="size-3 shrink-0" :class="session.pinned ? '-rotate-45 text-[var(--color-accent)]' : ''" aria-hidden="true" />
    </button>

    <!-- 「更多」：与右键同一个菜单（重命名 / 分叉 / 导出 / 归档 / 删除） -->
    <button v-if="!batchMode" type="button" :class="moreBtnCls"
      :aria-label="t('sidebar.moreActions')" :title="t('sidebar.moreActions')" aria-haspopup="menu"
      @click.stop="onMore">
      <Ellipsis class="size-3.5 shrink-0" aria-hidden="true" />
    </button>
  </div>
</template>
