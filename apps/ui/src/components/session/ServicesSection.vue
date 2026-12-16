<script setup lang="ts">
import { IconPlugConnected as Server, IconRefresh, IconTrash, IconX as X } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { managedServiceSessionConsumers, serviceDisplayState } from "@/lib/managed-services";
import { useSessionManagedServices } from "@/composables/useSessionManagedServices";
import { useManagedServicesStore } from "@/stores/managed-services";
import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import ProcessesSection from "@/components/session/ProcessesSection.vue";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chat";
import { useAgentServicesStore } from "@/stores/agent-services";
import { useRightPanelStore } from "@/stores/right-panel";
import { canRemoveProcess, useAgentProcessesStore } from "@/stores/agent-processes";

const services = useAgentServicesStore();
const rightPanel = useRightPanelStore();
const { killingIds } = storeToRefs(services);
const chat = useChatStore();
const managedStore = useManagedServicesStore();
const items = computed(() => services.itemsForSession(chat.sessionId ?? ""));
const { managedItems, error, loading, refresh, actionFor, canAct, actionLabel, ask, askTerminal, pending, dialog, close, confirm } = useSessionManagedServices(items);
const processes = useAgentProcessesStore();
// A command handed to the process-group tracker already has an actionable row above.
const processItems = computed(() => processes.items.filter((item) =>
  item.sessionId === chat.sessionId && !(item.status === "running" && items.value.some((service) => service.command === item.command)),
));
const failedProcesses = computed(() => processItems.value.filter((item) => item.status === "error"));
const exitedProcesses = computed(() => processItems.value.filter((item) => canRemoveProcess(item) && item.status !== "error"));
const itemCount = computed(() => items.value.length + managedItems.value.length + processItems.value.length);
const { t } = useI18n();
const open = ref(true);

onMounted(() => { services.bindEvents(); });

function focusService(id: string) {
  services.focus(id);
  rightPanel.ensureTab("services");
}

function managedDot(status: string): string {
  if (status === "ready" || status === "listening") return "bg-[var(--color-ok)]";
  if (status === "unhealthy" || status === "failed") return "bg-[var(--color-err)]";
  if (status === "waiting" || status === "starting" || status === "stopping") return "bg-[var(--color-accent)]";
  return "bg-[var(--color-dim)]";
}

function managedState(status: string): string {
  if (status === "ready" || status === "listening") return "text-[var(--color-ok)]";
  if (status === "unhealthy" || status === "failed") return "text-[var(--color-err)]";
  if (status === "waiting" || status === "starting" || status === "stopping") return "text-[var(--color-accent)]";
  return "text-[var(--color-dim)]";
}

function clearExited() {
  for (const item of exitedProcesses.value) processes.remove(item.id);
}
</script>

<template>
  <section v-if="itemCount || error" class="flex min-w-0 flex-col" data-environment-section="background">
    <SessionSectionHead
      :icon="Server"
      :title="t('envCard.backgroundProcesses')"
      :open="open"
      :alert-count="failedProcesses.length ? t('envCard.failedChip', { count: failedProcesses.length }) : undefined"
      :count="String(itemCount)"
      @toggle="open = !open"
    >
      <template #actions>
        <Button
          variant="ghost"
          size="icon-xs"
          class="size-[22px] flex-none rounded-[5px] px-0 text-[var(--color-mut)] hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt-strong)] dark:hover:bg-[var(--color-side-hover)]"
          :aria-label="t('workspaceManagement.refresh')"
          :disabled="loading"
          @click="refresh"
        >
          <IconRefresh class="size-[13px]" :class="loading ? 'animate-spin' : ''" aria-hidden="true" />
        </Button>
      </template>
    </SessionSectionHead>
    <p v-if="open && error" class="m-0 text-[11px] wrap-anywhere text-[var(--color-err)]" role="alert">{{ error }}</p>
    <div v-if="open" class="mt-0 flex min-w-0 flex-col gap-1">
      <div class="proc-list flex min-w-0 flex-col gap-1">
        <div v-if="processItems.length" class="proc-subbar flex items-center justify-between text-[11px] text-[var(--color-dim)]">
          <span class="tabular-nums">{{ t("envCard.processSummary", { failed: failedProcesses.length, exited: exitedProcesses.length }) }}</span>
          <Button
            v-if="exitedProcesses.length"
            variant="ghost"
            size="xs"
            class="h-auto min-h-0 rounded-[4px] px-1.5 py-px text-[11px] font-normal leading-[1.45] text-[var(--color-mut)] hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt-strong)] dark:hover:bg-[var(--color-side-hover)]"
            @click="clearExited"
          >
            {{ t("envCard.clearExited") }}
          </Button>
        </div>

        <div v-for="item in managedItems" :key="item.id" class="min-w-0">
          <div class="proc-row group/service flex min-w-0 items-center justify-between gap-2 rounded-[6px] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-2 py-[6px] hover:bg-[var(--color-side-hover)]">
            <Button
              variant="ghost"
              size="xs"
              class="h-auto min-w-0 flex-1 justify-start gap-2 px-0 py-0 text-left font-normal hover:bg-transparent dark:hover:bg-transparent"
              :title="item.cwd"
              @click="managedStore.focusedId = item.id; rightPanel.ensureTab('services')"
            >
              <span class="mt-[5px] size-[6.5px] flex-none rounded-full" :class="managedDot(serviceDisplayState(item))" aria-hidden="true" />
              <span class="proc-info flex min-w-0 flex-1 flex-col gap-px text-left">
                <span class="proc-name truncate text-[12px] font-medium leading-[1.45] text-[var(--color-txt)]">{{ item.name }}</span>
                <span class="proc-cmd truncate font-[family-name:var(--font-mono)] text-[10.5px] leading-[1.45] text-[var(--color-dim)]">{{ item.command || item.cwd }}</span>
              </span>
              <span class="proc-state flex-none text-[11px] font-medium tabular-nums" :class="managedState(serviceDisplayState(item))">{{ t(`workspaceManagement.statuses.${serviceDisplayState(item)}`) }} · {{ managedServiceSessionConsumers(item).length }}</span>
            </Button>
            <Button
              v-if="actionFor(item)"
              variant="ghost"
              size="icon-xs"
              class="size-[22px] flex-none rounded-[5px] px-0 text-[var(--color-mut)] opacity-0 transition-opacity group-hover/service:opacity-100 focus-visible:opacity-100 hover:bg-[var(--color-side-hover)] hover:text-[var(--color-err)] dark:hover:bg-[var(--color-side-hover)]"
              :disabled="!canAct(item)"
              :title="actionLabel(item)"
              :aria-label="actionFor(item) === 'stop' ? t('shell.closeService', { name: item.name }) : actionLabel(item)"
              @click="ask(item)"
            >
              <IconTrash v-if="actionFor(item) === 'dismiss'" class="size-[13px]" aria-hidden="true" />
              <X v-else class="size-[13px]" aria-hidden="true" />
            </Button>
          </div>
          <p v-if="managedStore.protectedByOther(item, chat.sessionId)" class="mb-0 mt-1 px-1 text-[11px] text-[var(--color-dim)]">{{ t('workspaceManagement.protectedByOther') }}</p>
          <p v-else-if="managedStore.actionErrors[item.id]" class="mb-0 mt-1 px-1 text-[11px] wrap-anywhere text-[var(--color-err)]" role="alert">{{ managedStore.actionErrors[item.id] }}</p>
        </div>

        <div v-for="item in items" :key="item.id" class="proc-row group/service flex min-w-0 items-center justify-between gap-2 rounded-[6px] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-2 py-[6px] hover:bg-[var(--color-side-hover)]">
          <Button
            variant="ghost"
            class="h-auto min-w-0 flex-1 justify-start gap-2 px-0 py-0 text-left font-normal hover:bg-transparent dark:hover:bg-transparent"
            :title="item.command"
            :aria-label="item.label"
            @click="focusService(item.id)"
          >
            <span class="mt-[5px] size-[6.5px] flex-none rounded-full bg-[var(--color-ok)]" aria-hidden="true" />
            <span class="proc-info flex min-w-0 flex-1 flex-col gap-px text-left">
              <span class="proc-name truncate text-[12px] font-medium leading-[1.45] text-[var(--color-txt)]">{{ item.label }}</span>
              <span class="proc-cmd truncate font-[family-name:var(--font-mono)] text-[10.5px] leading-[1.45] text-[var(--color-dim)]">{{ item.command }}</span>
            </span>
            <span class="proc-state flex-none text-[11px] font-medium tabular-nums text-[var(--color-accent)]">{{ item.pids.length }} · {{ services.durationLabel(item.startedAt) }}</span>
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            class="size-[22px] flex-none rounded-[5px] px-0 text-[var(--color-mut)] opacity-0 transition-opacity group-hover/service:opacity-100 focus-visible:opacity-100 hover:bg-[var(--color-side-hover)] hover:text-[var(--color-err)] dark:hover:bg-[var(--color-side-hover)]"
            :disabled="killingIds[item.id] === true"
            :aria-label="t('shell.closeService', { name: item.label })"
            :title="t('shell.closeServiceTitle')"
            @click="askTerminal(item)"
          >
            <X class="size-[13px]" aria-hidden="true" />
          </Button>
        </div>

        <ProcessesSection embedded :entries="processItems" />
      </div>
    </div>
  </section>
  <ConfirmDialog v-if="dialog" open v-bind="dialog" :pending="pending" @update:open="close" @confirm="confirm" />
</template>
