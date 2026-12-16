<script setup lang="ts">
import { IconDevices as MonitorSmartphone, IconAlertTriangle as TriangleAlert } from "@tabler/icons-vue";
import { computed, onUnmounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import type { ComputerUseProbe } from "@vela/shared";
import { Switch } from "@/components/ui/switch";
import { useAgentStore } from "@/stores/agent";

/** 桌面自动化（CUA）总开关：agent 工具域 cua.* 的注册前提，默认关闭（高风险） */
const { t } = useI18n();
const agentStore = useAgentStore();
const { settings } = storeToRefs(agentStore);

const isMac = computed(() => navigator.userAgent.includes("Mac"));
const openError = ref("");
const availabilityError = ref("");
const probing = ref(false);
const probeResult = ref<ComputerUseProbe | null>(null);
let probeRevision = 0;

async function checkAvailability() {
  if (!settings.value.cuaEnabled || !window.vela?.cua?.probe) return;
  const revision = ++probeRevision;
  probing.value = true;
  try {
    const result = await window.vela.cua.probe();
    if (revision !== probeRevision) return;
    probeResult.value = result;
    availabilityError.value = result.supported ? "" : result.reason ?? t("settings.agent.cuaOpenFailed");
  } catch (error) {
    if (revision === probeRevision) availabilityError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (revision === probeRevision) probing.value = false;
  }
}

watch(() => settings.value.cuaEnabled, enabled => {
  probeRevision++; probeResult.value = null; availabilityError.value = ""; probing.value = false;
  if (enabled) void checkAvailability();
}, { immediate: true });
onUnmounted(() => { probeRevision++; });

function toggle() {
  openError.value = "";
  void agentStore.updateSettings({ cuaEnabled: !settings.value.cuaEnabled }).catch(cause => {
    openError.value = cause instanceof Error ? cause.message : t("computerUse.unavailable");
  });
}

/** macOS 辅助功能授权面板深链（TCC Privacy_Accessibility） */
async function openAccessibilitySettings() {
  await openPrivacySettings("Privacy_Accessibility");
}
async function openPrivacySettings(pane: "Privacy_Accessibility" | "Privacy_ScreenCapture") {
  openError.value = "";
  try {
    const result = await window.vela?.app.openExternal(
      `x-apple.systempreferences:com.apple.preference.security?${pane}`,
    );
    if (!result?.ok) openError.value = result?.error || t("computerUse.openSettingsFailed");
  } catch {
    openError.value = t("computerUse.openSettingsFailed");
  }
}
</script>

<template>
  <section id="set-agent-cua" class="flex flex-col gap-2.5 scroll-mt-2">
    <div class="flex items-center gap-2">
      <MonitorSmartphone :size="15" class="text-[var(--color-mut)]" />
      <h3 class="m-0 text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.agent.cuaTitle") }}</h3>
    </div>
    <div class="flex flex-col gap-2 rounded-xl border border-[var(--color-line-soft)] bg-[var(--color-np-btn-bg)] p-3">
      <div class="flex items-center justify-between gap-2">
        <div class="text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ t("computerUse.enabled") }}</div>
        <Switch
          :model-value="settings.cuaEnabled"
          :aria-label="t('settings.agent.cuaEnable')"
          @update:model-value="toggle"
        />
      </div>
      <p class="m-0 text-[11px] leading-snug text-[var(--color-mut)]">
        {{ t("computerUse.description") }}
      </p>
      <div
        v-if="settings.cuaEnabled"
        class="flex items-start gap-2 rounded-lg bg-[color-mix(in_srgb,var(--agent-approval)_10%,transparent)] px-3 py-2 text-[11px] text-[var(--color-mut)]"
      >
        <TriangleAlert :size="14" class="mt-0.5 flex-none text-[var(--agent-approval)]" />
        {{ t("computerUse.policy") }}
      </div>
    </div>
    <template v-if="settings.cuaEnabled">
      <div v-if="isMac" class="flex flex-col gap-1 text-[12px] text-[var(--color-mut)]" data-testid="computer-use-permissions">
        <div class="flex items-center justify-between gap-3"><span>{{ t('computerUse.accessibility') }}</span><span>{{ t(`computerUse.permission.${probeResult?.accessibility || 'unknown'}`) }}</span></div>
        <div class="flex items-center justify-between gap-3"><span>{{ t('computerUse.screenRecording') }}</span><span>{{ t(`computerUse.permission.${probeResult?.screenRecording || 'unknown'}`) }}</span></div>
      </div>
      <p v-if="availabilityError" role="alert" class="m-0 text-[11px] text-[var(--agent-approval)]">{{ availabilityError }}</p>
      <Button variant="outline" size="sm" class="self-start" :disabled="probing" @click="checkAvailability">
        {{ t("settings.skills.rescan") }}
      </Button>
    </template>
    <!-- macOS：辅助功能授权引导（CUA 鼠标/键盘控制的前置条件） -->
    <Button
      v-if="settings.cuaEnabled && isMac"
      variant="outline"
      size="sm"
      class="self-start"
      @click="openAccessibilitySettings"
    >
      {{ t("settings.agent.cuaOpenAccessibility") }}
    </Button>
    <Button v-if="settings.cuaEnabled && isMac" variant="outline" size="sm" class="self-start" @click="openPrivacySettings('Privacy_ScreenCapture')">{{ t('computerUse.openScreenRecording') }}</Button>
    <p v-if="openError" role="alert" class="m-0 text-[11px] text-[var(--agent-approval)]">{{ openError }}</p>
  </section>
</template>
