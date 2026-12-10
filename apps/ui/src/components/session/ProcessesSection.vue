<script setup lang="ts">
import { IconChevronDown as ChevronDown, IconChevronRight as ChevronRight, IconTerminal2 as SquareTerminal, IconX as X } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import { Button } from "@/components/ui/button";
import { PROCESS_STATUS_META, useAgentProcessesStore } from "@/stores/agent-processes";

import type { AgentProcess, AgentProcessStatus } from "@/stores/agent-processes";

/**
 * 会话信息悬浮窗「进程」节：Agent runTerminal 调起的**持续运行**终端服务
 * （dev server / watch / serve 等，由 isPersistentCommand 过滤）。
 * 运行中置顶展示状态；下方罗列历史常驻进程，点击展开命令与输出。
 */
const processes = useAgentProcessesStore();
const props = defineProps<{ embedded?: boolean; entries?: AgentProcess[] }>();
const { t } = useI18n();
const { expandedId } = storeToRefs(processes);
const items = computed(() => props.entries ?? processes.items);
const runningCount = computed(() => items.value.filter((item) => item.status === "running").length);
const open = ref(true);

function meta(status: AgentProcessStatus) {
  return PROCESS_STATUS_META[status] ?? PROCESS_STATUS_META.running;
}

/** 运行中的排前面，其余按开始时间倒序 */
function ordered() {
  return [...items.value].sort((a, b) => {
    const aRun = a.status === "running" ? 0 : 1;
    const bRun = b.status === "running" ? 0 : 1;
    if (aRun !== bRun) {
      return aRun - bRun;
    }
    return b.startedAt - a.startedAt;
  });
}
</script>

<template>
  <section v-if="items.length" class="flex flex-col">
    <SessionSectionHead
      v-if="!embedded"
      :icon="SquareTerminal"
      :title="t('shell.terminalServices')"
      :open="open"
      :count="`${runningCount}/${items.length}`"
      @toggle="open = !open"
    />

    <div v-if="embedded || open" class="flex flex-col gap-1" :class="embedded ? '' : 'mt-1'">
      <div
        v-for="item in ordered()"
        :key="item.id"
        class="overflow-hidden rounded-[var(--radius-sm)]"
        :class="expandedId === item.id ? 'bg-[var(--color-np-btn-bg)]' : ''"
      >
        <div class="group/process flex items-center">
          <Button
            variant="ghost"
            class="h-auto min-h-7 min-w-0 flex-1 justify-start gap-2 rounded-[var(--radius-sm)] px-1 py-1 text-left font-normal hover:bg-[var(--color-menu-hover)]"
            :aria-expanded="expandedId === item.id"
            @click="processes.toggle(item.id)"
          >
            <SquareTerminal class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-txt)]">
              {{ item.command || t("shell.emptyCommand") }}
            </span>
            <span class="flex-none text-[10px]" :class="meta(item.status).cls">
              {{ meta(item.status).label }}
            </span>
            <component
              :is="expandedId === item.id ? ChevronDown : ChevronRight"
              class="size-3 flex-none text-[var(--color-dim)]"
              aria-hidden="true"
            />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            class="size-5! mr-1 flex-none rounded-[4px]! text-[var(--color-dim)] opacity-60 group-hover/process:opacity-100 hover:text-[var(--color-del)]"
            :aria-label="t('shell.removeProcess', { name: item.command || t('shell.emptyCommand') })"
            :title="t('shell.removeProcessTitle')"
            @click="processes.remove(item.id)"
          >
            <X class="size-3" />
          </Button>
        </div>

        <div v-if="expandedId === item.id" class="flex flex-col gap-1 px-2 pb-2">
          <p v-if="item.summary" class="m-0 text-[11px] text-[var(--color-mut)]">{{ item.summary }}</p>
          <p v-if="item.error" class="m-0 text-[11px] text-[var(--color-err,#c45c5c)]">{{ item.error }}</p>
          <pre
            v-if="item.output"
            class="m-0 max-h-32 overflow-auto whitespace-pre-wrap rounded-md bg-[var(--color-np-btn-bg)] p-2 font-[family-name:var(--font-mono)] text-[10px] text-[var(--color-txt)]"
          >{{ item.output }}</pre>
        </div>
      </div>
    </div>
  </section>
</template>
