<script setup lang="ts">
import { IconShieldCheck as ShieldCheck, IconAlertTriangle as TriangleAlert } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";

import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";
import { useAgentStore } from "@/stores/agent";

import type { PermissionMode } from "@vela/shared";
import { PERMISSION_MODES } from "@vela/shared";

/** 权限三档：默认 / 智能 / 完全访问（写全局 agent 设置，同步运行中的 API 会话） */
const { t } = useI18n();
const agentStore = useAgentStore();
const { settings } = storeToRefs(agentStore);

function pickMode(mode: PermissionMode) {
  void agentStore.updateSettings({ permissionMode: mode });
}
</script>

<template>
  <section id="set-agent-permission" class="flex flex-col gap-2.5 scroll-mt-2">
    <div class="flex items-center gap-2">
      <ShieldCheck :size="15" class="text-[var(--color-mut)]" />
      <h3 class="m-0 text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.agent.permissionTitle") }}</h3>
    </div>
    <p class="m-0 text-[12px] text-[var(--color-mut)]">
      {{ t("settings.agent.permissionDesc") }}
    </p>
    <div class="grid gap-2 @[620px]/settings:grid-cols-3">
      <Button
        v-for="item in PERMISSION_MODES"
        :key="item.id"
        variant="ghost"
        class="h-auto min-w-0 flex flex-col items-start justify-start gap-1 whitespace-normal rounded-[var(--radius-lg)] border p-3 text-left font-normal transition-colors"
        :class="
          settings.permissionMode === item.id
            ? 'border-[color-mix(in_srgb,var(--color-accent)_55%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)] hover:bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)] dark:hover:bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)]'
            : 'border-[var(--color-line)] hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)]'
        "
        :aria-pressed="settings.permissionMode === item.id"
        @click="pickMode(item.id)"
      >
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">
            {{ t(`settings.agent.permission.${item.id}.label`) }}
          </span>
          <Tag size="compact" v-if="item.id === 'full'" variant="secondary">{{ t("settings.agent.highRisk") }}</Tag>
        </div>
        <p class="m-0 text-[12px] leading-relaxed text-[var(--color-mut)]">
          {{ t(`settings.agent.permission.${item.id}.desc`) }}
        </p>
      </Button>
    </div>
    <div
      v-if="settings.permissionMode === 'full'"
      class="flex items-start gap-2 rounded-lg bg-[color-mix(in_srgb,var(--agent-approval)_10%,transparent)] px-3 py-2 text-[12px] leading-relaxed text-[var(--color-mut)]"
    >
      <TriangleAlert :size="14" class="mt-0.5 flex-none text-[var(--agent-approval)]" />
      {{ t("settings.agent.fullWarning") }}
    </div>
  </section>
</template>
