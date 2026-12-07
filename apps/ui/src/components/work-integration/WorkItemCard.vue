<script setup lang="ts">
import { CalendarClockIcon, CodeIcon, TagIcon } from "@lucide/vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { useWorkIntegrationStore } from "@/stores/work-integration";

import type { WorkItem } from "@zen/shared";

/**
 * 单条任务卡片：全部 Tab 平铺与状态 Tab 的折叠分区共用一份。
 * 推进 / 选目录 / 删除会把错误提示与二次确认留给页面，其余动作自己调 store。
 */
const props = defineProps<{
  item: WorkItem;
  /** 匹配到的项目开发版本；只作上下文，不用于切分支 */
  devVersion?: string | null;
}>();

const emit = defineEmits<{ advance: []; chooseDir: []; delete: [] }>();

const { t } = useI18n();
const store = useWorkIntegrationStore();

function kindLabel(item: WorkItem): string {
  return item.kind ? t(`workIntegration.kind.${item.kind}`) : t("workIntegration.kind.unclassified");
}

/** 分类不只靠颜色：每种分类有独立图标 + 文字 + 描边色 */
function kindIcon(item: WorkItem) {
  return item.kind === "code" ? CodeIcon : item.kind === "daily" ? CalendarClockIcon : TagIcon;
}

function kindChipClass(item: WorkItem): string {
  if (item.kind === "code") {
    return "border-[var(--color-line)] text-[var(--color-accent)]";
  }
  if (item.kind === "daily") {
    return "border-[var(--color-line)] text-[var(--color-ok)]";
  }
  return "border-[var(--color-line)] text-[var(--color-accent-2)]";
}

function statusLabel(value: WorkItem["status"]): string {
  return t(`workIntegration.status.${value}`);
}

/**
 * 能推进的分类：代码任务与未分类任务（本机手动推进不因「分类/负责人不明」被拦住，
 * 未分类条目只走计划模式，先出澄清计划）。日常任务只标记完成，不建会话。
 */
const canAdvance = computed(() => props.item.kind === "code" || props.item.kind === null);

/** 人工纠正分类：只接受两个明确值，空值表示不改 */
function onKindChange(event: Event) {
  const value = (event.target as HTMLSelectElement).value;
  if (value === "code" || value === "daily") {
    void store.setItemKind(props.item.id, value);
  }
}
</script>

<template>
  <article
    class="rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3"
    :data-item-id="item.id"
    :data-kind="item.kind ?? 'unclassified'"
  >
    <div class="flex items-start gap-2">
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 items-center gap-1.5">
          <span
            :data-kind-badge="item.kind ?? 'unclassified'"
            class="inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px]"
            :class="kindChipClass(item)"
          >
            <component :is="kindIcon(item)" class="size-3" />
            {{ kindLabel(item) }}
          </span>
          <p class="truncate text-[13px] font-medium text-[var(--color-txt-strong)]">
            {{ item.title }}
          </p>
        </div>
        <p class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--color-mut)]">
          <span>{{ item.ownerName || t("workIntegration.blocked.owner_unknown") }}</span>
          <span data-item-due>
            {{ item.dueAt ? new Date(item.dueAt).toLocaleDateString() : t("workIntegration.item.dueNone") }}
          </span>
          <span>{{ item.projectHint || t("workIntegration.item.noProject") }}</span>
          <span>{{ t("workIntegration.item.sources", { n: item.sources.length }) }}</span>
        </p>
        <!-- 待确认要说清具体缺什么，而不是只给一个「待确认」标签 -->
        <p
          v-if="item.confirmReason"
          :data-confirm-reason="item.confirmReason"
          class="mt-1 text-[12px] text-[var(--color-accent-2)]"
        >
          {{ t(`workIntegration.confirmReason.${item.confirmReason}`) }}
        </p>
        <p
          v-if="item.blockedReason"
          :data-blocked-reason="item.blockedReason"
          class="mt-1 text-[12px] text-[var(--color-accent-2)]"
        >
          {{ t(`workIntegration.blocked.${item.blockedReason}`, item.blockedReason) }}
        </p>
        <!-- 代码任务才展示目录与版本；日常任务不需要目录 -->
        <p
          v-if="item.kind === 'code' && item.workspacePath"
          data-item-workspace
          class="mt-1 truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]"
        >
          {{ item.workspacePath }}
        </p>
        <p v-if="item.kind === 'code' && devVersion" data-item-version class="mt-1 text-[11px] text-[var(--color-dim)]">
          {{ t("workIntegration.item.version", { version: devVersion }) }}
        </p>
      </div>
      <span class="shrink-0 rounded-full bg-[var(--color-side-hover)] px-2 py-0.5 text-[11px] text-[var(--color-mut)]">
        {{ statusLabel(item.status) }}
      </span>
    </div>

    <ul v-if="item.sources.length" class="mt-2 flex flex-col gap-1">
      <li v-for="source in item.sources" :key="source.id" class="text-[12px] text-[var(--color-dim)]">
        <span class="text-[var(--color-mut)]">{{ source.sourceName }}</span>
        <span class="mx-1">·</span>{{ source.excerpt }}
      </li>
    </ul>

    <div class="mt-2 flex flex-wrap items-center gap-2">
      <!-- 代码 / 未分类任务：推进 / 打开执行会话；缺目录的代码任务可补选目录 -->
      <template v-if="canAdvance && item.status !== 'done'">
        <Button size="sm" variant="outline" data-action="advance" @click="emit('advance')">
          {{ item.sessionId ? t("workIntegration.actions.advanceAgain") : t("workIntegration.actions.advance") }}
        </Button>
        <!-- 未分类条目信息不全：推进只会先出澄清计划，不直接执行 -->
        <span v-if="item.kind === null" data-advance-hint class="text-[11px] text-[var(--color-dim)]">
          {{ t("workIntegration.actions.advancePlanHint") }}
        </span>
        <Button
          v-if="item.kind === 'code' && !item.workspacePath"
          size="sm"
          variant="ghost"
          data-action="choose-dir"
          @click="emit('chooseDir')"
        >
          {{ t("workIntegration.actions.chooseDir") }}
        </Button>
      </template>
      <!-- 日常任务与待确认任务都只需人工确认完成 -->
      <Button
        v-if="item.status !== 'done'"
        size="sm"
        variant="ghost"
        data-action="done"
        @click="store.setItemStatus(item.id, 'done')"
      >
        {{ t("workIntegration.actions.confirmDone") }}
      </Button>
      <Button
        v-else
        size="sm"
        variant="ghost"
        data-action="reopen"
        @click="store.setItemStatus(item.id, 'todo')"
      >
        {{ t("workIntegration.actions.reopen") }}
      </Button>
      <select
        data-action="kind"
        class="rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-transparent px-1.5 py-1 text-[11px] text-[var(--color-mut)]"
        :aria-label="t('workIntegration.item.kindLabel')"
        :value="item.kind ?? ''"
        @change="onKindChange"
      >
        <option value="">{{ t("workIntegration.kind.unclassified") }}</option>
        <option value="code">{{ t("workIntegration.kind.code") }}</option>
        <option value="daily">{{ t("workIntegration.kind.daily") }}</option>
      </select>
      <span class="flex-1" />
      <Button size="sm" variant="ghost" data-action="delete" @click="emit('delete')">
        {{ t("workIntegration.actions.delete") }}
      </Button>
    </div>
  </article>
</template>
