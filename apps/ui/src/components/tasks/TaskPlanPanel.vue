<script setup lang="ts">
import { IconFileText as FileText } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { planApprovable, planVisible } from "@/lib/tasks";

import type { TaskPlanState } from "@zen/shared";

/**
 * 执行计划卡：状态完全来自主进程 tasks:plan-state，本组件只做映射与展示。
 * generating（生成中）/ pending（正文 + 批准并开始）/ approved（徽标）/ stale（已失效）/ none（尚未规划）；
 * not_required（通知类或只读任务）不渲染。
 */
const props = defineProps<{
  state: TaskPlanState | null;
}>();

const emit = defineEmits<{
  approve: [];
}>();

const { t } = useI18n();

const visible = computed(() => planVisible(props.state));
const status = computed(() => props.state?.status ?? "none");
const markdown = computed(() => props.state?.markdown ?? "");
const canApprove = computed(() => planApprovable(props.state));

const BADGE_KEYS: Record<string, string> = {
  generating: "tasks.plan.generating",
  pending: "tasks.plan.pending",
  approved: "tasks.plan.approved",
  stale: "tasks.plan.stale",
};
const badgeKey = computed(() => BADGE_KEYS[status.value] ?? "");
</script>

<template>
  <section
    v-if="visible"
    class="flex flex-col gap-1.5 rounded-[var(--radius-lg)] border border-[var(--color-line)] bg-[var(--color-panel)] px-2.5 py-2"
    data-testid="task-plan"
    :data-plan-status="status"
    :aria-busy="status === 'generating'"
  >
    <div class="flex min-w-0 items-center gap-1.5">
      <FileText class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
      <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">{{ t("tasks.plan.title") }}</span>
      <Badge
        v-if="badgeKey"
        variant="outline"
        class="text-[10px]"
        :data-testid="`task-plan-${status}`"
      >
        {{ t(badgeKey) }}
      </Badge>
    </div>

    <p
      v-if="status === 'generating'"
      class="m-0 text-[11px] leading-normal text-[var(--color-mut)]"
      role="status"
      data-testid="task-plan-hint-generating"
    >
      {{ t("tasks.plan.generatingHint") }}
    </p>

    <template v-else-if="status === 'none'">
      <p class="m-0 text-[11px] leading-normal text-[var(--color-mut)]" data-testid="task-plan-hint-none">
        {{ t("tasks.plan.noneHint") }}
      </p>
    </template>

    <template v-else>
      <p
        class="m-0 max-h-32 overflow-y-auto whitespace-pre-wrap rounded-[var(--radius-sm)] bg-[var(--color-sunken)] p-2 text-[11px] leading-normal text-[var(--color-txt)]"
      >{{ markdown }}</p>

      <div v-if="status === 'pending'" class="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          :disabled="!canApprove"
          :title="canApprove ? t('tasks.plan.hint') : t('tasks.plan.staleHint')"
          data-testid="task-approve-plan"
          @click="emit('approve')"
        >
          {{ t("tasks.plan.approveAndStart") }}
        </Button>
        <span v-if="canApprove" class="text-[10px] text-[var(--color-dim)]">{{ t("tasks.plan.hint") }}</span>
      </div>

      <p
        v-else-if="status === 'approved'"
        class="m-0 text-[10px] text-[var(--color-dim)]"
        data-testid="task-plan-hint-approved"
      >
        {{ t("tasks.plan.approvedHint") }}
      </p>

      <p
        v-else-if="status === 'stale'"
        class="m-0 text-[10px] text-[var(--color-mut)]"
        data-testid="task-plan-hint-stale"
      >
        {{ t("tasks.plan.staleHint") }}
      </p>
    </template>
  </section>
</template>
