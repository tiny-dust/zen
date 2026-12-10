<script setup lang="ts">
import { IconPlugConnected as Server, IconX as X } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted, ref, toRef } from "vue";
import { useI18n } from "vue-i18n";

import { managedServiceSessionConsumers, visibleManagedServiceInstances } from "@/lib/managed-services";
import { useSessionManagedServices } from "@/composables/useSessionManagedServices";
import { useManagedServicesStore } from "@/stores/managed-services";
import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import ProcessesSection from "@/components/session/ProcessesSection.vue";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chat";
import { useAgentServicesStore } from "@/stores/agent-services";
import { useRightPanelStore } from "@/stores/right-panel";
import { useAgentProcessesStore } from "@/stores/agent-processes";

/**
 * 会话信息卡「服务」节：共享服务与主进程收集的 runTerminal 长驻进程
 * （dev server / watch 等，进程组跟踪）。
 * 这里只显示优化后的展示名（完整命令作为悬停提示）；点击条目在右栏
 * 「服务」面板查看完整命令、目录与实时终端输出，行内 X 关闭整个进程组。
 */
const services = useAgentServicesStore();
const rightPanel = useRightPanelStore();
const { error, killingIds } = storeToRefs(services);
const chat = useChatStore();
const managed = useSessionManagedServices(toRef(chat, "sessionId"), toRef(chat, "sessionWorkspaceId"));
const managedStore = useManagedServicesStore();
const managedInstances = computed(() => visibleManagedServiceInstances(managed.instances.value));
const items = computed(() => services.itemsForSession(chat.sessionId ?? ""));
const processes = useAgentProcessesStore();
// A command handed to the process-group tracker already has an actionable row above.
const processItems = computed(() => processes.items.filter((item) =>
  item.sessionId === chat.sessionId && !(item.status === "running" && items.value.some((service) => service.command === item.command)),
));
const itemCount = computed(() => items.value.length + managedInstances.value.length + processItems.value.length);
const { t } = useI18n();
const open = ref(true);

onMounted(() => {
  services.bindEvents();
});

/** 点击条目：打开右栏「服务」面板并展开该服务 */
function focusService(id: string) {
  services.focus(id);
  rightPanel.ensureTab("services");
}
</script>

<template>
  <section v-if="itemCount || error || managed.error.value" class="flex min-w-0 flex-col" data-environment-section="background">
    <SessionSectionHead
      :icon="Server"
      :title="t('envCard.backgroundProcesses')"
      :open="open"
      :count="String(itemCount)"
      @toggle="open = !open"
    />

    <p
      v-if="open && error"
      class="m-0 mt-1 truncate px-1 font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-err)]"
    >
      {{ error }}
    </p>

    <p v-if="open && managed.error.value" class="px-1 text-[11px] text-[var(--color-err)]" role="alert">{{ managed.error.value }}</p>
    <div v-if="open" class="mt-1 flex flex-col gap-0.5">
      <Button v-for="item in managedInstances" :key="item.id" variant="ghost" size="xs" class="h-auto min-h-7 justify-start text-left" @click="managedStore.focusedId = item.id; rightPanel.ensureTab('services')">
        <Server class="size-3.5 flex-none" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate">{{ item.name }}</span>
        <span class="text-[10px] text-[var(--color-mut)]">{{ t(`workspaceManagement.statuses.${item.status}`) }} · {{ managedServiceSessionConsumers(item).length }}</span>
      </Button>
      <div
        v-for="item in items"
        :key="item.id"
        class="group/service flex items-center gap-1 px-1 text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]"
      >
        <Button
          variant="ghost"
          class="h-auto min-h-7 min-w-0 flex-1 justify-start gap-1 rounded-[var(--radius-sm)] px-0 py-1 text-left font-normal hover:bg-transparent"
          :title="item.command"
          :aria-label="item.label"
          @click="focusService(item.id)"
        >
          <span class="h-3.5 w-0.5 flex-none rounded-full bg-[var(--color-accent)]" aria-hidden="true" />
          <Server class="size-3.5 flex-none" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate text-[12px]">
            {{ item.label }}
          </span>
          <span class="flex-none text-[10px] text-[var(--color-dim)]" :title="t('shell.aliveProcessCount')">
            {{ item.pids.length }}
          </span>
          <span class="flex-none text-[10px] text-[var(--color-dim)]">
            {{ services.durationLabel(item.startedAt) }}
          </span>
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          class="size-5! flex-none rounded-[4px]! text-[var(--color-dim)] group-hover/service:opacity-100 hover:text-[var(--color-del)] md:opacity-60"
          :disabled="killingIds[item.id] === true"
          :aria-label="t('shell.closeService', { name: item.label })"
          :title="t('shell.closeServiceTitle')"
          @click="services.kill(item.id)"
        >
          <X class="size-3" />
        </Button>
      </div>
      <ProcessesSection embedded :entries="processItems" />
    </div>
  </section>
</template>
