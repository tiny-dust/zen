<script setup lang="ts">
import { IconChevronDown as ChevronDown, IconChevronRight as ChevronRight, IconTerminal2 as SquareTerminal, IconX as X } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import { Button } from "@/components/ui/button";
import { PROCESS_STATUS_META, useAgentProcessesStore } from "@/stores/agent-processes";

import type { AgentProcess, AgentProcessStatus } from "@/stores/agent-processes";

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

function dotClass(status: AgentProcessStatus): string {
  if (status === "running") return "bg-[var(--color-ok)]";
  if (status === "error") return "bg-[var(--color-err)]";
  if (status === "input-streaming" || status === "awaiting-approval") return "bg-[var(--color-accent)]";
  return "bg-[var(--color-dim)]";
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
  <section v-if="items.length" class="flex min-w-0 flex-col">
    <SessionSectionHead
      v-if="!embedded"
      :icon="SquareTerminal"
      :title="t('shell.terminalServices')"
      :open="open"
      :count="`${runningCount}/${items.length}`"
      @toggle="open = !open"
    />

    <div v-if="embedded || open" class="flex min-w-0 flex-col gap-1" :class="embedded ? '' : 'mt-0'">
      <div
        v-for="item in ordered()"
        :key="item.id"
        class="proc-row overflow-hidden rounded-[6px] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] hover:bg-[var(--color-side-hover)]"
      >
        <div class="group/process flex min-w-0 items-center justify-between gap-2 px-2 py-[6px]">
          <Button
            variant="ghost"
            class="h-auto min-w-0 flex-1 justify-start gap-2 px-0 py-0 text-left font-normal hover:bg-transparent dark:hover:bg-transparent"
            :aria-expanded="expandedId === item.id"
            @click="processes.toggle(item.id)"
          >
            <span class="mt-[5px] size-[6.5px] flex-none rounded-full" :class="dotClass(item.status)" aria-hidden="true" />
            <span class="proc-info flex min-w-0 flex-1 flex-col gap-px text-left">
              <span class="proc-name truncate text-[12px] font-medium leading-[1.45] text-[var(--color-txt)]">
                {{ item.command || t("shell.emptyCommand") }}
              </span>
              <span class="proc-cmd truncate font-[family-name:var(--font-mono)] text-[10.5px] leading-[1.45] text-[var(--color-dim)]">
                {{ item.summary || t("shell.emptyCommand") }}
              </span>
            </span>
            <span class="proc-state flex-none text-[11px] font-medium tabular-nums" :class="meta(item.status).cls">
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
            size="icon-xs"
            class="size-[22px] flex-none rounded-[5px] px-0 text-[var(--color-mut)] opacity-0 transition-opacity group-hover/process:opacity-100 focus-visible:opacity-100 hover:bg-[var(--color-side-hover)] hover:text-[var(--color-err)] dark:hover:bg-[var(--color-side-hover)]"
            :aria-label="t('shell.removeProcess', { name: item.command || t('shell.emptyCommand') })"
            :title="t('shell.removeProcessTitle')"
            @click="processes.remove(item.id)"
          >
            <X class="size-[13px]" />
          </Button>
        </div>

        <div v-if="expandedId === item.id" class="flex flex-col gap-1 border-t border-[var(--color-line-soft)] px-2 pb-2 pt-1.5">
          <p v-if="item.summary" class="m-0 text-[11px] text-[var(--color-mut)]">{{ item.summary }}</p>
          <p v-if="item.error" class="m-0 text-[11px] text-[var(--color-err)]">{{ item.error }}</p>
          <pre
            v-if="item.output"
            class="m-0 max-h-32 overflow-auto whitespace-pre-wrap rounded-[6px] bg-[var(--color-sunken)] p-2 font-[family-name:var(--font-mono)] text-[10.5px] text-[var(--color-txt)]"
          >{{ item.output }}</pre>
        </div>
      </div>
    </div>
  </section>
</template>
