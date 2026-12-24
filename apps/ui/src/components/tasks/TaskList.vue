<script setup lang="ts">
import ResourceNotice from "@/components/base/ResourceNotice.vue";
import { IconChecklist } from "@tabler/icons-vue";
import TaskCard from "./TaskCard.vue";

import type { Task, TaskPlanState } from "@vela/shared";

/** 列表视图：卡片两列（容器窄时自动落成一列），与看板共用 TaskCard */
defineProps<{
  tasks: Task[];
  selectedId: string | null;
  emptyText: string;
  /** 全量任务（未按阶段/搜索过滤）：依赖门禁需要完整列表 */
  allTasks?: Task[];
  /** 计划状态（主进程 tasks:plan-state）：卡片计划条只读它 */
  planStates?: Record<string, TaskPlanState>;
}>();

const emit = defineEmits<{
  open: [task: Task];
  run: [task: Task];
  pause: [task: Task];
  approvePlan: [task: Task];
}>();
</script>

<template>
  <div
    v-if="tasks.length"
    class="grid gap-2"
    style="grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr))"
    data-testid="task-list"
  >
    <TaskCard
      v-for="task in tasks"
      :key="task.id"
      :task="task"
      :selected="task.id === selectedId"
      :all-tasks="allTasks"
      :plan-state="planStates?.[task.id] ?? null"
      @open="emit('open', task)"
      @run="emit('run', task)"
      @pause="emit('pause', task)"
      @approve-plan="emit('approvePlan', task)"
    />
  </div>
  <ResourceNotice v-else :icon="IconChecklist" :title="emptyText" />
</template>
