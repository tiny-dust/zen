<script setup lang="ts">
import { IconCheck as Check, IconChevronRight as ChevronRight, IconListCheck as ListChecks } from "@tabler/icons-vue";
import { computed, h, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import { Button } from "@/components/ui/button";
import { useSessionInfoStore } from "@/stores/session-info";
import { cn } from "@/lib/utils";

const sessionInfo = useSessionInfoStore();
const { t } = useI18n();
const open = ref(true);

const versions = computed(() => sessionInfo.versions);
const activeId = computed(() => sessionInfo.activeVersionId);
const tasks = computed(() => sessionInfo.activeTasks);
const doneCount = computed(() => sessionInfo.doneCount);
const progressPercent = computed(() => tasks.value.length ? Math.round((doneCount.value / tasks.value.length) * 100) : 0);

/** 任务条目勾选图标（主任务与子 Agent 组内条目共用） */
const TaskCheckIcon = (props: { done?: boolean }) =>
  h(
    "span",
    {
      class: cn(
        "mt-[2px] flex size-3.5 flex-none items-center justify-center rounded-full border-[1.4px]",
        props.done
          ? "border-[var(--color-add)] bg-[var(--diff-add-bg)] text-[var(--color-add)]"
          : "border-[var(--color-dim)] text-transparent",
      ),
      "aria-hidden": "true",
    },
    props.done ? h(Check, { class: "size-[9px]" }) : undefined,
  );
TaskCheckIcon.props = { done: { type: Boolean, default: false } };

/** 子 Agent 分组：无 agentName 的归主任务（置顶不折叠），其余按 agentName 分组可折叠 */
interface AgentGroup {
  name: string;
  items: typeof tasks.value;
  doneCount: number;
}

const mainTasks = computed(() => tasks.value.filter((task) => !task.agentName));
const agentGroups = computed<AgentGroup[]>(() => {
  const groups = new Map<string, typeof tasks.value>();
  for (const task of tasks.value) {
    if (!task.agentName) {
      continue;
    }
    const list = groups.get(task.agentName);
    if (list) {
      list.push(task);
    } else {
      groups.set(task.agentName, [task]);
    }
  }
  return [...groups].map(([name, items]) => ({
    name,
    items,
    doneCount: items.filter((item) => item.done).length,
  }));
});
/** 各组展开状态；不在 set 里即展开，组消失时清理残留 key */
const collapsed = ref(new Set<string>());
watch(agentGroups, (groups) => {
  for (const name of [...collapsed.value]) {
    if (!groups.some((group) => group.name === name)) {
      collapsed.value.delete(name);
    }
  }
});

function toggleGroup(name: string) {
  if (collapsed.value.has(name)) {
    collapsed.value.delete(name);
  } else {
    collapsed.value.add(name);
  }
}

function select(id: string) {
  sessionInfo.activeVersionId = id;
}

</script>

<template>
  <section class="flex min-w-0 flex-col">
    <SessionSectionHead
      :icon="ListChecks"
      :title="t('shell.taskList')"
      :open="open"
      :count="tasks.length ? `${doneCount}/${tasks.length}` : undefined"
      @toggle="open = !open"
    >
      <template #title-extra>
        <div
          v-if="versions.length > 1"
          class="inline-flex items-center gap-px rounded-[5px] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] p-px"
          role="tablist"
          :aria-label="t('shell.taskListVersions')"
        >
          <Button
            v-for="item in versions"
            :key="item.id"
            variant="ghost"
            role="tab"
            :aria-selected="item.id === activeId"
            :class="
              cn(
                'h-auto min-h-0 rounded-[4px] px-1.5 py-px text-[10.5px] font-medium leading-4',
                item.id === activeId
                  ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)] hover:bg-[var(--color-menu-active)] hover:text-[var(--color-txt-strong)] dark:hover:bg-[var(--color-menu-active)]'
                  : 'text-[var(--color-dim)] hover:bg-transparent hover:text-[var(--color-txt)] dark:hover:bg-transparent',
              )
            "
            @click="select(item.id)"
          >
            v{{ item.version }}
          </Button>
        </div>
      </template>
    </SessionSectionHead>

    <div v-if="open" class="mt-0 flex min-w-0 flex-col gap-1.5">
      <div
        v-if="tasks.length"
        class="h-0.5 w-full overflow-hidden rounded-full bg-[var(--color-chip-bg)]"
        aria-hidden="true"
      >
        <div
          class="h-full rounded-full bg-[var(--color-ok)] transition-[width] duration-200 ease-out"
          :style="{ width: `${progressPercent}%` }"
        />
      </div>

      <!-- 主任务（无 agentName）：置顶平铺，不参与分组折叠 -->
      <ul v-if="mainTasks.length" class="m-0 flex list-none flex-col gap-0.5 p-0">
        <li
          v-for="task in mainTasks"
          :key="task.id"
          class="-mx-1.5 flex items-start gap-2 rounded-[6px] px-1.5 py-[5px] text-left text-[12px] leading-[1.45] hover:bg-[var(--color-side-hover)]"
          :class="task.done ? 'text-[var(--color-dim)] line-through decoration-[var(--color-dim)]' : 'text-[var(--color-txt)]'"
        >
          <TaskCheckIcon :done="task.done" />
          <span class="min-w-0 flex-1 break-words">{{ task.label }}</span>
        </li>
      </ul>

      <!-- 子 Agent 分组：组头可点击折叠，展开后条目复用主任务行样式（缩进一档） -->
      <div v-for="group in agentGroups" :key="group.name" class="flex min-w-0 flex-col gap-0.5">
        <button
          type="button"
          class="-mx-1.5 flex h-auto w-fit cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-[5px] text-[12px] leading-[1.45] text-[var(--color-mut)] hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt)]"
          :aria-expanded="!collapsed.has(group.name)"
          @click="toggleGroup(group.name)"
        >
          <ChevronRight
            class="size-3 flex-none transition-transform"
            :class="collapsed.has(group.name) ? '' : 'rotate-90'"
            aria-hidden="true"
          />
          <span class="max-w-[180px] truncate font-medium">{{ group.name }}</span>
          <span class="text-[11px] text-[var(--color-dim)]">{{ group.doneCount }}/{{ group.items.length }}</span>
        </button>
        <ul v-if="!collapsed.has(group.name)" class="m-0 flex list-none flex-col gap-0.5 pl-3">
          <li
            v-for="task in group.items"
            :key="task.id"
            class="-mx-1.5 flex items-start gap-2 rounded-[6px] px-1.5 py-[5px] text-[12px] leading-[1.45] hover:bg-[var(--color-side-hover)]"
            :class="task.done ? 'text-[var(--color-dim)] line-through decoration-[var(--color-dim)]' : 'text-[var(--color-txt)]'"
          >
            <TaskCheckIcon :done="task.done" />
            <span class="min-w-0 flex-1 break-words">{{ task.label }}</span>
          </li>
        </ul>
      </div>

      <p v-if="!tasks.length" class="m-0 text-[11.5px] leading-[1.45] text-[var(--color-dim)]">{{ t("shell.noTasks") }}</p>
    </div>
  </section>
</template>
