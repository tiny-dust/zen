<script setup lang="ts">
import { IconDeviceDesktop, IconPlayerStop, IconMessageCircle, IconAlertTriangle } from "@tabler/icons-vue";
import ComputerUsePreview from "./ComputerUsePreview.vue";
import { computed, onMounted, onUnmounted } from "vue";
import { useI18n } from "vue-i18n";
import { storeToRefs } from "pinia";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { useComputerUseStore } from "@/stores/computer-use";
import { openSessionById } from "@/lib/open-session";
import { useWorkbenchPageStore } from "@/stores/workbench-page";

const { t } = useI18n();
const control = useComputerUseStore();
const { sessions, error } = storeToRefs(control);
const firstApp = computed(() => sessions.value[0]?.app?.name || t("computerUse.desktop"));
const label = computed(() => sessions.value.length ? t("computerUse.active", { app: firstApp.value }) : error.value || control.state.lastError || t("computerUse.title"));
let disconnect: (() => void) | undefined;
onMounted(() => { disconnect = control.connect(); });
onUnmounted(() => disconnect?.());

async function openSession(id: string) {
  try {
    if (await openSessionById(id)) useWorkbenchPageStore().open("chat");
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("computerUse.unavailable");
  }
}
</script>

<template>
  <DropdownMenu v-if="sessions.length || error || control.state.lastError">
    <DropdownMenuTrigger as-child>
      <Button variant="ghost" size="sm" class="computer-use-trigger h-7 min-w-7 max-w-40 shrink-0 gap-1.5 px-1.5 text-[12px] font-normal text-[var(--color-accent)]" :aria-label="label" :title="label" data-testid="computer-use-trigger">
        <IconDeviceDesktop v-if="sessions.length" class="size-3.5 shrink-0" aria-hidden="true" />
        <IconAlertTriangle v-else class="size-3.5 shrink-0 text-[var(--agent-approval)]" aria-hidden="true" />
        <span class="computer-use-name min-w-0 truncate">{{ sessions.length ? firstApp : t('computerUse.title') }}</span>
        <span v-if="sessions.length > 1" class="shrink-0 text-[11px] tabular-nums">+{{ sessions.length - 1 }}</span>
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" class="w-[300px] max-w-[calc(100vw-24px)] max-h-[75vh] overflow-y-auto p-2">
      <DropdownMenuLabel>{{ t("computerUse.title") }}</DropdownMenuLabel>
      <template v-for="item in sessions" :key="item.id">
        <div class="px-1.5 py-1">
          <p class="m-0 truncate text-[12px] font-medium text-[var(--color-txt)]">{{ item.app?.name || t('computerUse.desktop') }}</p>
          <p class="m-0 truncate text-[11px] leading-5 text-[var(--color-mut)]">{{ item.title }}</p>
          <p class="m-0 truncate text-[11px] text-[var(--color-dim)]" role="status">{{ t(`computerUse.phase.${item.phase}`) }}<span v-if="item.action"> · {{ item.action }}</span></p>
          <ComputerUsePreview :session="item" />
        </div>
        <DropdownMenuItem class="gap-2 text-[12px]" @select="openSession(item.sessionId)"><IconMessageCircle class="size-3.5" />{{ t('computerUse.openSession') }}</DropdownMenuItem>
        <DropdownMenuItem class="gap-2 text-[12px] text-[var(--color-err)]" :disabled="control.isStopping(item.id) || item.phase === 'stopping'" :data-control-stop="item.id" @select="control.stop(item.id)"><IconPlayerStop class="size-3.5" />{{ control.isStopping(item.id) || item.phase === 'stopping' ? t('computerUse.stopping') : t('computerUse.stop', { app: item.app?.name || t('computerUse.desktop') }) }}</DropdownMenuItem>
        <DropdownMenuSeparator />
      </template>
      <DropdownMenuItem v-if="sessions.length > 1" class="gap-2 text-[12px] text-[var(--color-err)]" :disabled="control.isStopping('*')" @select="control.stop()"><IconPlayerStop class="size-3.5" />{{ t('computerUse.stopAll') }}</DropdownMenuItem>
      <p v-if="error || control.state.lastError" role="alert" class="m-0 px-1.5 py-1 text-[11px] leading-4 text-[var(--color-err)]">{{ error || control.state.lastError }}</p>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<style scoped>
@container title-center (max-width: 680px) {
  .computer-use-name { display: none; }
}
</style>
