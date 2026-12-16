<script setup lang="ts">
import { IconChevronRight as ChevronRight, IconRefresh as RefreshCw, IconTerminal2 as Terminal, IconTrash, IconX as X } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted } from "vue";
import { useI18n } from "vue-i18n";

import { managedServiceSessionConsumers, serviceDisplayState, serviceDisplayPorts } from "@/lib/managed-services";
import { useSessionManagedServices } from "@/composables/useSessionManagedServices";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { useManagedServicesStore } from "@/stores/managed-services";
import ServiceOutput from "@/components/workspace/ServiceOutput.vue";
import { Button } from "@/components/ui/button";
import ServiceValidationControls from "@/components/workspace/ServiceValidationControls.vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { useChatStore } from "@/stores/chat";
import { useAgentServicesStore } from "@/stores/agent-services";

/** 右栏「服务」面板：共享服务与终端长驻进程。 */
const services = useAgentServicesStore();
const { killingIds, expandedId } = storeToRefs(services);
const managed = useManagedServicesStore();
const { t } = useI18n();
const chat = useChatStore();
const workspaces = useWorkspaceStore();
const workspace = computed(() => workspaces.groups.find((item) => item.id === chat.sessionWorkspaceId));
const items = computed(() => {
  const owners = new Map<string, string>();
  for (const group of workspaces.groups) {
    for (const session of group.sessions) owners.set(session.id, group.id);
  }
  const current = chat.sessionWorkspaceId || "common";
  if (chat.sessionId) owners.set(chat.sessionId, current);
  return services.items.filter((item) => {
    const id = item.sessionId.split("::")[0];
    const owner = owners.get(id) ?? workspaces.workspaceForPath(item.cwd);
    return owner === current;
  });
});
const { managedItems, error, loading, refresh, actionFor, canAct, actionLabel, ask, askTerminal, pending, dialog, close, confirm } = useSessionManagedServices(items);

onMounted(() => { services.bindEvents(); });

function startedAtLabel(startedAt: number): string {
  return new Date(startedAt).toLocaleString();
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">
    <Button variant="ghost" size="xs" class="self-end" :disabled="loading" @click="refresh"><RefreshCw />{{ t('workspaceManagement.refresh') }}</Button>
    <p v-if="error" class="panel-error" role="alert">{{ error }}</p>
    <p v-if="loading && !items.length && !managedItems.length" class="empty" role="status">{{ t("workspaceManagement.loading") }}</p>
    <p v-else-if="!error && !items.length && !managedItems.length" class="empty">{{ t("app.services.empty") }}</p>

    <h3 v-if="managedItems.length" class="service-heading">{{ t('workspaceManagement.managedGroup') }} <span>{{ managedItems.length }}</span></h3>
    <section v-for="item in managedItems" :key="item.id" class="service-card" :data-live="['ready', 'listening'].includes(serviceDisplayState(item))">
      <div class="row">
        <Button variant="ghost" class="summary" :aria-expanded="managed.focusedId === item.id" :title="item.command" @click="managed.focusedId = managed.focusedId === item.id ? '' : item.id">
          <ChevronRight class="chevron" aria-hidden="true" />
          <span class="identity">
            <strong>{{ item.name }}</strong>
            <span class="metrics">
              <span class="state" :class="{ fault: ['failed','unhealthy','cleanup-unconfirmed','unknown'].includes(item.status) }">{{ t(`workspaceManagement.statuses.${serviceDisplayState(item)}`) }}</span>
              <span v-if="item.ownership === 'external'">{{ t('workspaceManagement.externalService') }}</span>
              <span v-if="serviceDisplayPorts(item).length" class="port-label">{{ serviceDisplayPorts(item).map(port => ':' + port).join(' ') }}</span>
            </span>
          </span>
        </Button>
        <Button v-if="item.ownership !== 'external' || item.controllable" variant="ghost" size="icon-sm" :disabled="!canAct(item, 'restart')" :aria-label="t('workspaceManagement.restart')" :title="t('workspaceManagement.restart')" @click="ask(item, 'restart')"><RefreshCw /></Button>
        <Button v-if="actionFor(item)" variant="ghost" size="icon-sm" class="stop" :disabled="!canAct(item)" :aria-label="actionLabel(item)" :title="actionLabel(item)" @click="ask(item)">
          <IconTrash v-if="actionFor(item) === 'dismiss'" /><X v-else />
        </Button>
      </div>
      <ServiceValidationControls v-if="managed.focusedId === item.id || item.validation || managed.actionErrors[item.id]" class="px-2 pb-1" :instance="item" :session-id="chat.sessionId || ''" :sessions="workspace?.sessions" />
      <div v-if="managed.focusedId === item.id" class="flex flex-col gap-1.5 border-t border-[var(--color-line-soft)] px-2 py-1.5">
        <p v-if="item.ownership === 'external' && !item.controllable" class="m-0 text-[var(--color-dim)]">{{ t('workspaceManagement.externalServiceReadonly') }}</p>
        <p class="m-0 text-[var(--color-dim)]">{{ t('workspaceManagement.sharedConsumers', { n: managedServiceSessionConsumers(item).length }) }}</p>
        <p class="m-0 break-all font-[family-name:var(--font-mono)] text-[var(--color-txt)]">{{ item.command }}</p>
        <p class="m-0 break-all font-[family-name:var(--font-mono)] text-[var(--color-mut)]">{{ item.cwd }}</p>
        <p v-if="item.error && item.error !== managed.actionErrors[item.id]" class="m-0 whitespace-pre-wrap text-[var(--color-err)]" role="alert">{{ item.error }}</p>
        <ServiceOutput :label="item.name" :text="item.output" />
      </div>
    </section>

    <h3 v-if="items.length" class="service-heading">{{ t('workspaceManagement.terminalGroup') }} <span>{{ items.length }}</span></h3>
    <section v-for="item in items" :key="item.id" class="service-card" :data-live="!!item.pids.length">
      <div class="row">
        <Button variant="ghost" class="summary" :aria-expanded="expandedId === item.id" :title="item.command" @click="services.toggle(item.id)">
          <ChevronRight class="chevron" aria-hidden="true" />
          <span class="identity">
            <strong>{{ item.label }}</strong>
            <span class="metrics">
              <span class="state" :title="t('shell.aliveProcessCount')">{{ t('workspaceManagement.processCount', { count: item.pids.length }) }}</span>
              <span>{{ services.durationLabel(item.startedAt) }}</span>
            </span>
          </span>
        </Button>
        <Button variant="ghost" size="icon-sm" class="stop" :disabled="killingIds[item.id] === true"
          :aria-label="t('shell.closeService', { name: item.label })" :title="t('shell.closeServiceTitle')"
          @click="askTerminal(item)"><X /></Button>
      </div>
      <div
        v-if="expandedId === item.id"
        class="flex flex-col gap-1.5 border-t border-[var(--color-line-soft)] px-2 py-1.5"
      >
        <p class="m-0 break-all font-[family-name:var(--font-mono)] text-[var(--color-txt)]">
          {{ item.command }}
        </p>
        <p class="m-0 break-all font-[family-name:var(--font-mono)] text-[var(--color-mut)]">
          {{ item.cwd }}
        </p>
        <p class="m-0 text-[var(--color-dim)]">
          {{ t("shell.serviceStartedAt", { time: startedAtLabel(item.startedAt) }) }}
          · {{ t("shell.servicePids", { pids: item.pids.join(", ") }) }}
        </p>
        <!-- 真实进程指标：主进程采样不到时显示「指标不可用」，不填 0 -->
        <p class="m-0 text-[var(--color-dim)]" :title="t('shell.processStats')">
          {{ services.statLabel(item) }}
        </p>

        <div class="flex items-center gap-1 text-[var(--color-dim)]">
          <Terminal class="size-3 flex-none" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate">{{ t("app.services.outputTitle") }}</span>
        </div>
        <ServiceOutput v-if="item.output" :label="item.label" :text="item.output" />
        <p v-else>{{ t("app.services.outputPending") }}</p>
      </div>
    </section>
    <ConfirmDialog v-if="dialog" open v-bind="dialog" :pending="pending" @update:open="close" @confirm="confirm" />
  </div>
</template>

<style scoped>
.panel-error,.empty { margin:0; overflow-wrap:anywhere; font-size:var(--font-size-xs); line-height:1.6; padding:6px 4px; color:var(--color-err); }
.empty { text-align:center; padding-block:24px; color:var(--color-mut); }
.service-heading { display:flex; align-items:center; gap:6px; margin:6px 0 2px; color:var(--color-txt-strong); font-size:var(--font-size-sm); font-weight:600; }
.service-heading span { color:var(--color-mut); font-size:var(--font-size-xs); font-weight:500; font-variant-numeric:tabular-nums; }
.service-card { flex:none; min-width:0; border:1px solid var(--color-line-soft); border-radius:var(--radius-md); background:var(--color-set-card); }
.service-card[data-live=true] { border-color:color-mix(in srgb,var(--color-ok) 42%,var(--color-line-soft)); }
.service-card[data-live=true] .row { background:color-mix(in srgb,var(--color-ok) 7%,transparent); }
.row { display:flex; align-items:center; padding-right:4px; border-radius:inherit; color:var(--color-mut); }
.summary { display:flex; flex:1; min-width:0; height:auto; text-align:left; gap:6px; padding:8px; font-weight:400; }
.chevron { color:var(--color-mut); }
.summary[aria-expanded=true] .chevron { transform:rotate(90deg); }
.identity { flex:1; min-width:0; }
.identity strong { display:block; color:var(--color-txt-strong); font-size:var(--font-size-sm); font-weight:600; text-overflow:ellipsis; white-space:nowrap; overflow:hidden; }
.metrics { display:flex; gap:2px 8px; flex-wrap:wrap; color:var(--color-mut); white-space:normal; overflow-wrap:anywhere; margin-top:2px; font-size:var(--font-size-xs); }
.state { display:inline-flex; gap:5px; align-items:center; }
.state::before { content:""; flex:none; width:6px; height:6px; border-radius:50%; background:currentColor; }
[data-live=true] .state { color:var(--color-ok); }
.state.fault,.stop:hover { color:var(--color-err); }
.port-label { font-family:var(--font-mono); }
.service-card p { margin:0; font-size:var(--font-size-xs); overflow-wrap:anywhere; line-height:1.5; }
</style>
