<script setup lang="ts">
import { IconArrowUpCircle } from "@tabler/icons-vue";
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import SectionHeader from "@/components/settings/sections/SectionHeader.vue";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { useSettingsStore } from "@/stores/settings";

import type { UpdateStatusInfo } from "@vela/shared";

/** 软件更新（临时开放）：generic 更新源 + 检查/下载/安装 */
const { t } = useI18n();
const settingsStore = useSettingsStore();

const feedDraft = ref("");
const updateStatus = ref<UpdateStatusInfo>({ phase: "idle" });
const updateError = ref("");

const updateStatusText = computed(() => {
  switch (updateStatus.value.phase) {
    case "checking":
      return t("settings.update.statusChecking");
    case "available":
      return t("settings.update.statusAvailable", { version: updateStatus.value.version ?? "" });
    case "not-available":
      return t("settings.update.statusNotAvailable");
    case "downloading":
      return t("settings.update.statusDownloading", { percent: updateStatus.value.percent ?? 0 });
    case "downloaded":
      return t("settings.update.statusDownloaded", { version: updateStatus.value.version ?? "" });
    case "error":
      return updateStatus.value.message || t("settings.update.statusError");
    default:
      return "";
  }
});

const canInstall = computed(() => updateStatus.value.phase === "downloaded");
const canDownload = computed(() => updateStatus.value.phase === "available");
const appVersion = ref("");

onMounted(() => {
  feedDraft.value = settingsStore.settings.updateFeedUrl ?? "";
  const zen = window.vela;
  if (!zen) {
    return;
  }
  void zen.app.info().then((info) => {
    appVersion.value = info.version;
  });
  const off = zen.updates.onStatus((status) => {
    updateStatus.value = status;
    if (status.phase === "error") {
      updateError.value = status.message ?? t("settings.update.statusError");
    }
  });
  onUnmounted(off);
});

function installUpdate() {
  window.vela?.updates.install();
}

// 输入框失焦和点击检查会连续触发，检查须等同一份地址写入成功。
let savingFeed: Promise<boolean> | null = null;
const feedError = ref(false);
const pending = ref(false);
const busy = computed(() => pending.value || ["checking", "downloading"].includes(updateStatus.value.phase));

async function saveFeed(): Promise<boolean> {
  if (savingFeed) return savingFeed;
  const url = feedDraft.value.trim() || null;
  feedError.value = false;
  if ((settingsStore.settings.updateFeedUrl ?? null) === url) return true;
  savingFeed = settingsStore.setFeedUrl(url).then(() => {
    if ((feedDraft.value.trim() || null) === url) feedDraft.value = url ?? "";
    toast.ok(t("settings.update.feedSaved"));
    return true;
  }).catch(() => {
    feedError.value = true;
    return false;
  }).finally(() => { savingFeed = null; });
  return savingFeed;
}

async function runUpdate(action: "check" | "download") {
  const zen = window.vela;
  if (!zen || busy.value) return;
  pending.value = true;
  updateError.value = "";
  const failed = t(action === "check" ? "settings.update.checkFailed" : "settings.update.downloadFailed");
  try {
    if (action === "check" && !await saveFeed()) return;
    const result = await zen.updates[action]();
    if (!result.ok) updateError.value = result.error ?? failed;
  } catch {
    updateError.value = failed;
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <section id="set-general-update" class="flex flex-col gap-5">
    <SectionHeader
      :icon="IconArrowUpCircle"
      :title="t('settings.update.title')"
      :desc="appVersion ? t('settings.update.currentVersion', { version: appVersion }) : undefined"
    >
      <template #actions>
        <Button :variant="canInstall || canDownload ? 'outline' : 'default'" :disabled="busy" @click="runUpdate('check')">
          {{ updateStatus.phase === "checking" ? t("settings.update.checking") : t("settings.update.check") }}
        </Button>
        <Button v-if="canDownload" :disabled="busy" @click="runUpdate('download')">{{ t("settings.update.download") }}</Button>
        <Button v-if="canInstall" :disabled="busy" @click="installUpdate">{{ t("settings.update.install") }}</Button>
      </template>
    </SectionHeader>
    <p
      v-if="updateError || updateStatusText"
      class="m-0 text-[13px]"
      :class="updateError || updateStatus.phase === 'error' ? 'text-[var(--color-err)]' : 'text-[var(--color-mut)]'"
      role="status"
    >{{ updateError || updateStatusText }}</p>
    <div class="flex flex-col gap-2 rounded-xl border border-[var(--color-line)] bg-[var(--color-settings-card)] p-4">
      <label for="feed-url" class="text-[14px] font-medium text-[var(--color-txt-strong)]">{{ t("settings.update.feedAriaLabel") }}</label>
      <Input
        id="feed-url" v-model="feedDraft"
        class="h-9 w-full font-[family-name:var(--font-mono)] text-[13px]"
        :placeholder="t('settings.update.feedPlaceholder')"
        :aria-invalid="feedError"
        :aria-label="t('settings.update.feedAriaLabel')"
        @keydown.enter="saveFeed"
        @blur="saveFeed"
      />
      <p v-if="feedError" class="m-0 text-[12px] text-[var(--color-err)]" role="alert">{{ t("settings.update.feedFailed") }}</p>
      <p class="m-0 text-[12px] leading-relaxed text-[var(--color-mut)]">{{ t("settings.update.hint") }}</p>
    </div>
  </section>
</template>
