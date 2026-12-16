<script setup lang="ts">
import { IconDevices as MonitorSmartphone } from "@tabler/icons-vue";
import { computed, onMounted, onUnmounted, shallowRef } from "vue";
import { useI18n } from "vue-i18n";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

import type { RemoteStatus } from "@/types/zen-api";

const { t } = useI18n();
const config = shallowRef<RemoteStatus | null>(null);
const relayUrl = shallowRef("");
const deviceName = shallowRef("");
const pairCode = shallowRef("");
const error = shallowRef("");
const pending = shallowRef(false);
const confirmRevoke = shallowRef(false);
let offStatus: (() => void) | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

function clearPairCode() {
  clearTimeout(expiryTimer);
  expiryTimer = undefined;
  pairCode.value = "";
}

function updateStatus(next: RemoteStatus) {
  config.value = next;
  if (!next.enabled || next.status !== "connected") clearPairCode();
}

function updateConfig(next: RemoteStatus) {
  updateStatus(next);
  relayUrl.value = next.relayUrl;
  deviceName.value = next.deviceName;
}

onMounted(async () => {
  if (!window.vela?.remote) {
    error.value = t("settings.remote.unavailable");
    return;
  }
  offStatus = window.vela.remote.onStatus(updateStatus);
  try {
    updateConfig(await window.vela.remote.getConfig());
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("settings.remote.failed");
  }
});

onUnmounted(() => {
  offStatus?.();
  offStatus = undefined;
  clearPairCode();
});

async function saveConfig(enabled: boolean) {
  if (!window.vela?.remote || pending.value) return;
  pending.value = true;
  error.value = "";
  try {
    updateConfig(await window.vela.remote.setConfig({ relayUrl: relayUrl.value, deviceName: deviceName.value, enabled }));
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("settings.remote.failed");
  } finally {
    pending.value = false;
  }
}

async function requestCode() {
  if (!window.vela?.remote || pending.value) return;
  pending.value = true;
  error.value = "";
  clearPairCode();
  try {
    const result = await window.vela.remote.requestPairCode();
    const remaining = result.expiresAt - Date.now();
    if (!offStatus || !config.value?.enabled || config.value.status !== "connected") return;
    if (remaining <= 0) {
      error.value = t("settings.remote.failed");
      return;
    }
    pairCode.value = result.code;
    expiryTimer = setTimeout(clearPairCode, remaining);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("settings.remote.failed");
  } finally {
    pending.value = false;
  }
}

const accessLabel = computed(() => config.value?.access === "operate"
  ? t("remote.access.operate")
  : t("remote.access.view"));

/** 降级会由中继断开手机现有连接；这里只切档位，不动尚未保存的中继地址/设备名。 */
async function setAccess(operate: boolean) {
  if (!window.vela?.remote || pending.value) return;
  pending.value = true;
  error.value = "";
  try {
    updateStatus(await window.vela.remote.setAccess(operate ? "operate" : "view"));
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("remote.access.failed");
  } finally {
    pending.value = false;
  }
}

async function revoke() {
  if (!window.vela?.remote || pending.value) return;
  pending.value = true;
  error.value = "";
  try {
    updateConfig(await window.vela.remote.revoke());
    confirmRevoke.value = false;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("settings.remote.failed");
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <section id="set-remote-bridge" class="flex flex-col gap-3 scroll-mt-2">
    <div class="flex items-center gap-2">
      <MonitorSmartphone :size="15" class="text-[var(--color-mut)]" aria-hidden="true" />
      <h3 class="m-0 text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.remote.title") }}</h3>
    </div>
    <p class="m-0 text-[12px] text-[var(--color-mut)]">{{ t("settings.remote.description") }}</p>
    <div class="flex flex-col gap-3 rounded-xl border border-[var(--color-line)] p-3">
      <label for="remote-relay-url" class="text-[12px] font-medium text-[var(--color-txt-strong)]">{{ t("settings.remote.relayLabel") }}</label>
      <div class="flex flex-wrap items-center gap-2">
        <Input id="remote-relay-url" v-model="relayUrl" :placeholder="t('settings.remote.relayPlaceholder')" class="min-w-0 flex-1 text-[length:var(--font-size-sm)]" autocomplete="url" spellcheck="false" />
      </div>
      <p class="m-0 text-[12px] leading-relaxed text-[var(--color-mut)]">{{ t("settings.remote.relayHint") }}</p>
      <label for="remote-device-name" class="text-[12px] font-medium text-[var(--color-txt-strong)]">{{ t("settings.remote.deviceName") }}</label>
      <Input id="remote-device-name" v-model="deviceName" maxlength="100" autocomplete="off" />
      <Button variant="outline" size="sm" class="self-start" :disabled="pending || !config" @click="saveConfig(config?.enabled ?? false)">{{ t("settings.remote.save") }}</Button>
    </div>
    <div class="flex items-center justify-between gap-3 rounded-xl border border-[var(--color-line)] p-3">
      <div class="flex flex-col gap-1">
        <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">{{ t("settings.remote.enable") }}</span>
        <span class="text-[12px] leading-relaxed text-[var(--color-mut)]">{{ t("settings.remote.status", { value: t(`settings.remote.states.${config?.status ?? 'disabled'}`) }) }}</span>
      </div>
      <Switch :model-value="config?.enabled ?? false" :disabled="pending || !config" :aria-label="t('settings.remote.enable')" @update:model-value="(value) => saveConfig(value === true)" />
    </div>
    <div v-if="config?.enabled" class="flex flex-col gap-2 rounded-xl border border-[var(--color-line)] p-3">
      <div class="flex items-center justify-between gap-3">
        <div class="flex flex-col gap-1">
          <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">
            {{ t("remote.access.title") }}
            <span class="ml-1 text-[12px] leading-relaxed font-normal text-[var(--color-mut)]">{{ accessLabel }}</span>
          </span>
          <span id="remote-access-hint" class="text-[12px] leading-relaxed text-[var(--color-mut)]">{{ t("remote.access.readOnlyHint") }}</span>
        </div>
        <Switch
          :model-value="config?.access === 'operate'"
          :disabled="pending || !config"
          :aria-label="t('remote.access.switchLabel')"
          aria-describedby="remote-access-hint"
          @update:model-value="(value) => setAccess(value === true)"
        />
      </div>
      <span class="text-[12px] leading-relaxed text-[var(--color-mut)]">{{ t("remote.access.downgradeHint") }}</span>
    </div>
    <div v-if="config?.enabled" class="flex flex-col gap-2 rounded-xl border border-[var(--color-line)] p-3">
      <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">{{ t("settings.remote.pairTitle") }}</span>
      <p class="m-0 text-[12px] leading-relaxed text-[var(--color-mut)]">{{ t("settings.remote.pairHint") }}</p>
      <div class="flex flex-wrap items-center gap-2">
        <Button size="sm" :disabled="pending || config.status !== 'connected'" @click="requestCode">{{ t("settings.remote.generateCode") }}</Button>
        <span v-if="pairCode" class="font-[family-name:var(--font-mono)] text-lg tracking-[0.2em] text-[var(--color-txt-strong)]" role="status">{{ pairCode }}</span>
      </div>
      <p v-if="pairCode" class="m-0 text-[12px] leading-relaxed text-[var(--color-mut)]">{{ t("settings.remote.codeExpiry") }}</p>
    </div>
    <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--color-line)] p-3">
      <span class="text-[12px] leading-relaxed text-[var(--color-mut)]">{{ t("settings.remote.revokeHint") }}</span>
      <Button variant="destructive" size="sm" :disabled="pending || config?.status !== 'connected'" @click="confirmRevoke = true">{{ t("settings.remote.revoke") }}</Button>
    </div>
    <p v-if="config?.error || error" class="m-0 text-[12px] leading-relaxed text-[var(--color-err)]" role="alert">{{ error || config?.error }}</p>
    <ConfirmDialog :open="confirmRevoke" :title="t('settings.remote.revokeTitle')" :description="t('settings.remote.revokeDescription')" :confirm-label="t('settings.remote.revoke')" :pending="pending" @update:open="confirmRevoke = $event" @confirm="revoke" />
  </section>
</template>
