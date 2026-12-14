<script setup lang="ts">
import { IconLoader2 as Loader2, IconRefresh as RefreshCw, IconTerminal2 as Terminal, IconX as X } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import type { ManagedServiceInstance } from "@vela/shared";

import { managedServiceSessionConsumers, visibleManagedServiceInstances } from "@/lib/managed-services";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { useManagedServicesStore } from "@/stores/managed-services";
import FeatureIcon from "@/components/icon/FeatureIcon.vue";
import { Button } from "@/components/ui/button";
import ServiceValidationControls from "@/components/workspace/ServiceValidationControls.vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { useChatStore } from "@/stores/chat";
import { useAgentServicesStore } from "@/stores/agent-services";

/**
 * 右栏「服务」面板：共享服务与终端长驻进程（dev server / watch 等）。
 * 左列只显示优化后的展示名（label），选中后在下方展示完整命令、目录、
 * 进程与终端输出尾部（runTerminal 的 outputTail 由主进程实时累计）。
 */
const services = useAgentServicesStore();
const { error, killingIds, expandedId } = storeToRefs(services);
const managed = useManagedServicesStore();
const confirmation = ref<{ action: "restart" | "stop"; instance: ManagedServiceInstance } | null>(null);
const { t } = useI18n();
const chat = useChatStore();
const workspaces = useWorkspaceStore();
const workspace = computed(() => workspaces.groups.find((item) => item.id === chat.sessionWorkspaceId));
const managedItems = computed(() => visibleManagedServiceInstances(managed.instancesForWorkspace(chat.sessionWorkspaceId || "")));
const items = computed(() => {
  const sessionIds = new Set(workspace.value?.sessions.map((item) => item.id) ?? [chat.sessionId]);
  const root = workspace.value?.path?.replace(/\\/g, "/").replace(/\/+$/, "");
  return services.items.filter((item) => {
    const cwd = item.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    return sessionIds.has(item.sessionId.split("::")[0]) || (!!root && (cwd === root || cwd.startsWith(`${root}/`)));
  });
});

onMounted(() => {
  services.bindEvents();
});

watch(() => chat.sessionWorkspaceId, (workspaceId) => {
  confirmation.value = null;
  if (!workspaceId || !window.vela?.managedServices) return;
  managed.bindEvents();
  void managed.load(workspaceId);
}, { immediate: true });

async function confirmManagedAction() {
  const action = confirmation.value;
  if (!action) return;
  const current = managedItems.value.find((item) => item.id === action.instance.id);
  if (!current || !chat.sessionId || (current.ownership === "external" && !current.controllable)) {
    confirmation.value = null;
    return;
  }
  if (managed.protectedByOther(current, chat.sessionId || "")) { confirmation.value = null; return; }
  const ok = action.action === "restart" ? await managed.restart(action.instance.id, chat.sessionId || undefined) : await managed.stop(action.instance.id, chat.sessionId || undefined);
  if (ok) confirmation.value = null;
}

function startedAtLabel(startedAt: number): string {
  return new Date(startedAt).toLocaleString();
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">

    <p v-if="error" class="m-0 truncate px-1 text-[11px] text-[var(--color-err)]" role="alert">
      {{ error }}
    </p>
    <p v-if="managed.error" class="m-0 whitespace-pre-wrap px-1 text-[11px] text-[var(--color-err)]" role="alert">{{ managed.error }}</p>
    <p v-if="!items.length && !managedItems.length" class="m-0 px-1 py-3 text-[12px] text-[var(--color-mut)]">
      {{ t("app.services.empty") }}
    </p>

    <section v-for="item in managedItems" :key="item.id" class="rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-set-card)]">
      <div class="flex items-center gap-1 pr-1.5">
        <Button variant="ghost" class="h-auto min-h-8 min-w-0 flex-1 justify-start gap-1.5 rounded-[var(--radius-sm)] px-2 py-1 text-left font-normal" :aria-expanded="managed.focusedId === item.id" :title="item.command" @click="managed.focusedId = managed.focusedId === item.id ? '' : item.id">
          <FeatureIcon name="service" class="size-3.5 flex-none" />
          <span class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-txt)]">{{ item.name }}</span>
          <span v-if="item.ownership === 'external'" class="flex-none text-[10px] text-[var(--color-dim)]">{{ t('workspaceManagement.externalService') }}</span>
          <span class="flex-none text-[10px] text-[var(--color-dim)]">{{ t(`workspaceManagement.statuses.${item.status}`) }}</span>
        </Button>
        <Button v-if="item.ownership !== 'external' || item.controllable" variant="ghost" size="icon-sm" class="size-5! flex-none text-[var(--color-dim)]" :disabled="managed.pending || !chat.sessionId || managed.protectedByOther(item, chat.sessionId || '') || ['reserved', 'starting', 'stopping', 'unknown', 'cleanup-unconfirmed'].includes(item.status)" :aria-label="t('workspaceManagement.restart')" :title="t('workspaceManagement.restart')" @click="confirmation = { action: 'restart', instance: item }"><RefreshCw class="size-3" /></Button>
        <Button v-if="item.ownership !== 'external' || item.controllable" variant="ghost" size="icon-sm" class="size-5! flex-none text-[var(--color-dim)] hover:text-[var(--color-del)]" :disabled="managed.pending || !chat.sessionId || managed.protectedByOther(item, chat.sessionId || '') || ['exited', 'unknown'].includes(item.status)" :aria-label="t('workspaceManagement.stop')" :title="t('workspaceManagement.stop')" @click="confirmation = { action: 'stop', instance: item }"><X class="size-3" /></Button>
      </div>
      <ServiceValidationControls class="px-2 pb-1" :instance="item" :session-id="chat.sessionId || ''" :sessions="workspace?.sessions" />
      <div v-if="managed.focusedId === item.id" class="flex flex-col gap-1.5 border-t border-[var(--color-line-soft)] px-2 py-1.5">
        <p v-if="item.ownership === 'external' && !item.controllable" class="m-0 text-[10px] text-[var(--color-dim)]">{{ t('workspaceManagement.externalServiceReadonly') }}</p>
        <p class="m-0 text-[10px] text-[var(--color-dim)]">{{ t('workspaceManagement.sharedConsumers', { n: managedServiceSessionConsumers(item).length }) }}<span v-if="item.ports.length"> · {{ item.ports.join(', ') }}</span></p>
        <p class="m-0 break-all font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-txt)]">{{ item.command }}</p>
        <p class="m-0 break-all font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-mut)]">{{ item.cwd }}</p>
        <p v-if="item.error" class="m-0 whitespace-pre-wrap text-[11px] text-[var(--color-err)]" role="alert">{{ item.error }}</p>
        <pre class="m-0 max-h-[46vh] overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] bg-[var(--color-code-bg)] p-2 font-[family-name:var(--font-mono)] text-[11px] leading-relaxed text-[var(--color-code-fg)]">{{ item.output || t('workspaceManagement.noLogs') }}</pre>
      </div>
    </section>

    <section
      v-for="item in items"
      :key="item.id"
      class="rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-set-card)]"
    >
      <div class="flex items-center gap-1 pr-1.5">
        <Button
          variant="ghost"
          class="h-auto min-h-8 min-w-0 flex-1 justify-start gap-1.5 rounded-[var(--radius-sm)] px-2 py-1 text-left font-normal"
          :aria-expanded="expandedId === item.id"
          :title="item.command"
          @click="services.toggle(item.id)"
        >
          <FeatureIcon name="service" class="size-3.5 flex-none" />
          <span class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-txt)]">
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
          class="size-5! flex-none rounded-[4px]! text-[var(--color-dim)] hover:text-[var(--color-del)]"
          :disabled="killingIds[item.id] === true"
          :aria-label="t('shell.closeService', { name: item.label })"
          :title="t('shell.closeServiceTitle')"
          @click="services.kill(item.id)"
        >
          <X class="size-3" />
        </Button>
      </div>

      <div
        v-if="expandedId === item.id"
        class="flex flex-col gap-1.5 border-t border-[var(--color-line-soft)] px-2 py-1.5"
      >
        <p class="m-0 break-all font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-txt)]">
          {{ item.command }}
        </p>
        <p class="m-0 break-all font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-mut)]">
          {{ item.cwd }}
        </p>
        <p class="m-0 text-[10px] text-[var(--color-dim)]">
          {{ t("shell.serviceStartedAt", { time: startedAtLabel(item.startedAt) }) }}
          · {{ t("shell.servicePids", { pids: item.pids.join(", ") }) }}
        </p>
        <!-- 真实进程指标：主进程采样不到时显示「指标不可用」，不填 0 -->
        <p class="m-0 text-[10px] text-[var(--color-dim)]" :title="t('shell.processStats')">
          {{ services.statLabel(item) }}
        </p>

        <div class="flex items-center gap-1 text-[10px] text-[var(--color-dim)]">
          <Terminal class="size-3 flex-none" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate">{{ t("app.services.outputTitle") }}</span>
        </div>
        <pre
          v-if="item.output"
          class="m-0 max-h-[46vh] overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] bg-[var(--color-code-bg)] p-2 font-[family-name:var(--font-mono)] text-[11px] leading-relaxed text-[var(--color-code-fg)]"
        >{{ item.output }}</pre>
        <p v-else class="m-0 flex items-center gap-1.5 text-[11px] text-[var(--color-dim)]">
          <Loader2 class="size-3 animate-spin" aria-hidden="true" />
          {{ t("app.services.outputPending") }}
        </p>
      </div>
    </section>
    <ConfirmDialog :open="!!confirmation" :title="confirmation ? t(`workspaceManagement.${confirmation.action}Title`) : ''" :description="confirmation ? t(`workspaceManagement.${confirmation.action === 'restart' && confirmation.instance.ownership === 'external' ? 'restartExternal' : confirmation.action}Description`, { name: confirmation.instance.name, command: confirmation.instance.command, n: managedServiceSessionConsumers(confirmation.instance).length }) : ''" :confirm-label="confirmation ? t(`workspaceManagement.${confirmation.action}`) : ''" :pending="managed.pending" @update:open="(open) => { if (!open) confirmation = null; }" @confirm="confirmManagedAction" />
  </div>
</template>
