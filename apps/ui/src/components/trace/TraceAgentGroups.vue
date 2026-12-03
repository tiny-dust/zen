<script setup lang="ts">
import { IconArrowBackUp as SubArrow } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/lib/trace/format";
import type { TraceGroup } from "@/lib/trace/groups";

/**
 * 运行轨迹的 Agent 分组条：全部 / 主 Agent / 每个真实执行过的子 Agent 实例。
 * 分组数据由 `lib/trace/groups` 按真实 id 组装（spawnAgent 结果 id + Agents 面板节点），
 * 这里只负责展示：实例名 + 状态 + 步骤数，选中后由工作台切换到对应文档。
 */
const props = defineProps<{
  groups: readonly TraceGroup[];
  activeId: string;
}>();

const emit = defineEmits<{ select: [id: string] }>();

const { t } = useI18n();

const active = computed(() => props.groups.find((group) => group.id === props.activeId) ?? null);

const SUB_STATUS_KEYS: Record<string, string> = {
  queued: "queued",
  waiting_deps: "waitingDeps",
  waiting_user: "waitingUser",
  running: "running",
  done: "done",
  error: "error",
  cancelled: "cancelled",
};

/** 状态文案：子 Agent 有状态机取值时用它（排队 / 等依赖 / 等回答），否则回落到轨迹状态 */
function statusLabel(group: TraceGroup): string {
  const key = group.agentStatus ? SUB_STATUS_KEYS[group.agentStatus] : undefined;
  if (key) {
    return t(`app.agents.status.${key}`);
  }
  if (group.status === "error") {
    return t("trace.failed");
  }
  if (group.status === "running") {
    return t("trace.running");
  }
  if (group.status === "stopped") {
    return t("trace.stopped");
  }
  return t("trace.done");
}

/** 实例标题：专家名优先；同一专家（或同名子 Agent）派发多次时带「第 N 次」 */
function labelOf(group: TraceGroup): string {
  const base = group.expertName || group.name || t("trace.groupSubAgent");
  return group.kind === "sub" && (group.labelTotal ?? 1) > 1
    ? `${base} · ${t("trace.groupRunN", { n: group.ordinal ?? 1 })}`
    : base;
}

function titleOf(group: TraceGroup): string {
  const parts = [labelOf(group), statusLabel(group)];
  if (group.kind === "sub" && group.task) {
    parts.push(group.task);
  }
  return parts.join(" · ");
}

const summary = computed(() => {
  const group = active.value;
  if (!group || group.kind !== "sub") {
    return null;
  }
  const result = group.result ?? group.error ?? "";
  return {
    group,
    result: result.split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? "",
    task: group.task?.split("\n").map((line) => line.trim()).find(Boolean) ?? "",
    duration: formatDuration(group.durationMs),
    attempts:
      group.attempts !== undefined && group.attempts > 0
        ? t("trace.groupAttempts", {
            n: group.attempts,
            max: group.maxAttempts ?? group.attempts,
          })
        : "",
  };
});
</script>

<template>
  <div class="agent-groups">
    <nav class="group-bar" :aria-label="t('trace.groupsAria')">
      <Button
        v-for="group in props.groups"
        :key="group.id"
        variant="ghost"
        size="xs"
        class="group-chip"
        :aria-pressed="group.id === props.activeId"
        :data-kind="group.kind"
        :data-depth="group.depth"
        :data-status="group.status"
        :title="titleOf(group)"
        @click="emit('select', group.id)"
      >
        <SubArrow v-if="group.depth > 0" :size="11" class="group-nest" aria-hidden="true" />
        <span class="group-dot" aria-hidden="true" />
        <span class="group-name">{{ labelOf(group) }}</span>
        <span class="group-count">{{ group.nodeCount }}</span>
      </Button>
    </nav>

    <section v-if="summary" class="group-summary" :aria-label="t('trace.groupSummary')">
      <div class="summary-head">
        <span class="summary-name">{{ labelOf(summary.group) }}</span>
        <Badge
          :variant="
            summary.group.status === 'error'
              ? 'destructive'
              : summary.group.status === 'done'
                ? 'secondary'
                : 'outline'
          "
        >
          {{ statusLabel(summary.group) }}
        </Badge>
        <span class="summary-meta">
          <span v-if="summary.group.toolCount !== undefined">
            {{ t("trace.toolCalls") }} {{ summary.group.toolCount }}
          </span>
          <span v-if="summary.duration">{{ t("trace.elapsed") }} {{ summary.duration }}</span>
          <span v-if="summary.attempts">{{ summary.attempts }}</span>
          <span v-if="summary.group.expertName && summary.group.name && summary.group.name !== summary.group.expertName">
            {{ summary.group.name }}
          </span>
        </span>
      </div>
      <p v-if="summary.task" class="summary-task" :title="summary.group.task">
        {{ summary.task }}
      </p>
      <p
        v-if="summary.result"
        class="summary-result"
        :data-error="summary.group.status === 'error' || undefined"
      >
        {{ summary.result }}
      </p>
      <p v-if="summary.group.nodeCount === 0" class="summary-empty">
        {{ t("trace.groupEmptyHint") }}
      </p>
    </section>
  </div>
</template>

<style scoped>
.agent-groups {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}

.group-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  padding-bottom: 2px;
  scrollbar-width: none;
}

.group-chip {
  flex: none;
  gap: 4px;
  height: var(--control-h-sm);
  padding: 0 8px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-shell);
  background: var(--color-sunken);
  color: var(--color-mut);
  font-size: 11px;
  font-weight: 400;
}

.group-chip[aria-pressed="true"] {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  color: var(--color-txt-strong);
  font-weight: 500;
}

/* 嵌套实例：小箭头前缀，视觉上从属于父实例 */
.group-chip:has(.group-nest) {
  padding-inline-start: 6px;
}

.group-nest {
  flex: none;
  color: var(--color-dim);
}

.group-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 999px;
  background: var(--color-line-strong);
}

.group-chip[data-status="done"] .group-dot {
  background: var(--color-ok, #3d9a6a);
}

.group-chip[data-status="running"] .group-dot {
  background: var(--color-accent);
}

.group-chip[data-status="error"] .group-dot {
  background: var(--agent-danger);
}

.group-name {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.group-count {
  padding: 0 5px;
  border-radius: var(--radius-shell);
  background: var(--color-raise);
  font-family: var(--font-mono);
  font-size: 10px;
  line-height: 16px;
}

.group-summary {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
  padding: 6px 10px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-sunken);
}

.summary-head {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.summary-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-txt-strong);
}

.summary-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--color-dim);
}

.summary-task {
  margin: 0;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-mut);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.summary-result {
  margin: 0;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-txt);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.summary-result[data-error="true"] {
  color: var(--agent-danger);
}

.summary-empty {
  margin: 0;
  font-size: 11px;
  color: var(--color-dim);
}
</style>
