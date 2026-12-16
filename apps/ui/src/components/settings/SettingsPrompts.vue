<script setup lang="ts">
import { storeToRefs } from "pinia";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useAgentStore } from "@/stores/agent";

import { promptVersionKey, resolvePresetVersion, type AgentSettings, type PromptViewVersion } from "@vela/shared";

/**
 * 提示词配置：内置预设可切换 中 / 英 / 提炼版（推荐）预览；
 * 选择预设即写入 agent 设置，下一次会话使用。
 */
const { t } = useI18n();
const agentStore = useAgentStore();
const { settings, presets } = storeToRefs(agentStore);
const previewId = computed(() => settings.value.prompt.presetId);
const saving = ref(false);
const feedback = ref<"saved" | "restored" | "failed" | null>(null);
const confirmation = ref<"reset" | "copy" | null>(null);
const draft = ref<string | null>(null);
const customDraft = ref<string | null>(null);
const customText = computed(() => customDraft.value ?? settings.value.prompt.customText);
const editor = ref<InstanceType<typeof Textarea>>();
const editing = computed(() => draft.value !== null);

const activePreset = computed(
  () => presets.value.find((item) => item.id === settings.value.prompt.presetId) ?? null,
);

const activePresetName = computed(() => {
  if (settings.value.prompt.presetId === "custom") {
    return t("settings.prompts.customName");
  }
  return activePreset.value?.name ?? t("settings.prompts.zenDefaultName");
});

const viewVersion = computed(() => activePreset.value
  ? resolvePresetVersion(activePreset.value, settings.value.prompt.version)
  : "distilled");
const versionKey = computed(() => promptVersionKey(previewId.value, viewVersion.value));
const original = computed(() => activePreset.value?.versions?.[viewVersion.value] ?? activePreset.value?.text ?? "");
const override = computed(() => settings.value.promptOverrides?.[versionKey.value]);
const previewText = computed(() => override.value || original.value);
const previewChars = computed(() => (previewId.value === "custom"
  ? customText.value : draft.value ?? previewText.value).length.toLocaleString());

const availableVersions = computed(() => {
  const versions = activePreset.value?.versions;
  if (!versions) {
    return [] as Array<{ id: PromptViewVersion; label: string }>;
  }
  const list: Array<{ id: PromptViewVersion; label: string }> = [];
  if (versions.zh) {
    list.push({ id: "zh", label: t("settings.prompts.versionZh") });
  }
  if (versions.en) {
    list.push({ id: "en", label: t("settings.prompts.versionEn") });
  }
  if (versions.distilled) {
    list.push({ id: "distilled", label: t("settings.prompts.versionDistilled") });
  }
  return list;
});

const versionNote = computed(() => {
  if (viewVersion.value === "distilled") {
    return t("settings.prompts.versionNoteDistilled");
  }
  if (viewVersion.value === "en") {
    return t("settings.prompts.versionNoteEn");
  }
  return t("settings.prompts.versionNoteZh");
});

async function update(patch: Partial<AgentSettings>, success: "saved" | "restored" | null = null) {
  if (saving.value) return;
  saving.value = true;
  feedback.value = null;
  try {
    if (!window.vela?.agent) throw new Error("Agent unavailable");
    await agentStore.updateSettings(patch);
    draft.value = null;
    feedback.value = success;
  } catch {
    feedback.value = "failed";
  } finally {
    saving.value = false;
    confirmation.value = null;
  }
}

function selectPreset(id: string) {
  if (id === previewId.value) return;
  // 待保存的自定义文本随选择一起写入，避免旧的定时器重新选中“自定义”。
  clearTimer();
  const preset = presets.value.find(item => item.id === id);
  void update({ prompt: { customText: customText.value, presetId: id, version: preset?.defaultView ?? "distilled" } });
}

function selectVersion(version: PromptViewVersion) {
  if (version !== viewVersion.value) void update({ prompt: { ...settings.value.prompt, version } });
}

async function editVersion() {
  feedback.value = null;
  draft.value = previewText.value;
  await nextTick();
  editor.value?.focus();
}

function saveVersion(text: string) {
  const value = text === original.value ? "" : text;
  void update({ promptOverrides: { [versionKey.value]: value } }, value ? "saved" : "restored");
}

function applyPreviewAsCustom(confirmed = false) {
  const existing = settings.value.prompt.customText;
  if (!confirmed && existing && existing !== previewText.value) {
    confirmation.value = "copy";
    return;
  }
  void update({ prompt: { presetId: "custom", customText: previewText.value } }, "saved");
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function clearTimer() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
}
async function saveCustom() {
  clearTimer();
  if (previewId.value !== "custom" || customDraft.value === null) return;
  const text = customDraft.value;
  try {
    if (!window.vela?.agent) throw new Error("Agent unavailable");
    await agentStore.updateSettings({ prompt: { presetId: "custom", customText: text } });
    // 写入期间可继续输入，新草稿不可被上次保存的回执覆盖。
    if (customDraft.value === text) {
      customDraft.value = null;
      feedback.value = "saved";
    }
  } catch {
    if (customDraft.value === text) feedback.value = "failed";
  }
}

function onCustomInput(event: Event) {
  customDraft.value = (event.target as HTMLTextAreaElement).value;
  feedback.value = null;
  clearTimer();
  saveTimer = setTimeout(saveCustom, 600);
}

onBeforeUnmount(() => { if (saveTimer) saveCustom(); });
watch(versionKey, () => {
  clearTimer();
  customDraft.value = null;
  draft.value = null;
  feedback.value = null;
  confirmation.value = null;
});
</script>

<template>
  <div class="flex flex-col gap-5">
    <section id="set-prompts-presets" class="flex flex-col gap-2.5 scroll-mt-2">
      <div class="flex flex-wrap items-center gap-2">
        <h3 class="m-0 text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.prompts.title") }}</h3>
        <Tag size="compact" variant="secondary">{{ t("settings.prompts.currentBadge", { name: activePresetName }) }}</Tag>
      </div>
      <p class="m-0 text-[12px] text-[var(--color-mut)]">
        {{ t("settings.prompts.description") }}
      </p>
      <div class="grid gap-2 @[520px]/settings:grid-cols-2">
        <Button
          v-for="preset in presets"
          :key="preset.id"
          variant="ghost"
          :disabled="saving || editing"
          class="h-auto min-w-0 flex flex-col items-start justify-start gap-1 whitespace-normal rounded-[var(--radius-lg)] border p-3 text-left font-normal transition-colors"
          :class="
            settings.prompt.presetId === preset.id
              ? 'border-[color-mix(in_srgb,var(--color-accent)_55%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)] hover:bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)] dark:hover:bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)]'
              : 'border-[var(--color-line)] hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)]'
          "
          :aria-pressed="settings.prompt.presetId === preset.id"
          @click="selectPreset(preset.id)"
        >
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">
              {{ preset.name }}
            </span>
            <Tag size="compact"
              v-if="preset.kind === 'full'"
              class="bg-[color-mix(in_srgb,var(--color-accent)_14%,transparent)]! text-[var(--color-accent)]!"
              variant="secondary"
            >
              {{ t("settings.prompts.fullOriginalBadge") }}
            </Tag>
          </div>
          <p class="m-0 text-[12px] leading-relaxed text-[var(--color-mut)]">
            {{ preset.description }}
          </p>
          <p :title="preset.origin" class="m-0 mt-auto max-w-full truncate text-[11px] text-[var(--color-dim)]">
            {{ t("settings.prompts.originPrefix", { origin: preset.origin }) }}
          </p>
        </Button>
        <Button
          variant="ghost"
          :disabled="saving || editing"
          class="h-auto min-w-0 flex flex-col items-start justify-start gap-1 whitespace-normal rounded-[var(--radius-lg)] border p-3 text-left font-normal transition-colors"
          :class="
            settings.prompt.presetId === 'custom'
              ? 'border-[color-mix(in_srgb,var(--color-accent)_55%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)] hover:bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)] dark:hover:bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)]'
              : 'border-[var(--color-line)] hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)]'
          "
          :aria-pressed="settings.prompt.presetId === 'custom'"
          @click="selectPreset('custom')"
        >
          <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">{{ t("settings.prompts.customName") }}</span>
          <p class="m-0 text-[12px] leading-relaxed text-[var(--color-mut)]">
            {{ t("settings.prompts.customDesc") }}
          </p>
        </Button>
      </div>
    </section>

    <section class="flex flex-col gap-2">
      <div
        class="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-[var(--color-txt-strong)]"
      >
        <h3 class="m-0">
          {{ previewId === 'custom' ? t('settings.prompts.editCustom') : t(editing ? 'settings.prompts.edit' : 'settings.prompts.preview') }}
        </h3>
        <Tag v-if="override" size="compact" variant="secondary">{{ t("settings.prompts.modified") }}</Tag>
        <span class="text-[11px] font-normal text-[var(--color-dim)]">{{ t("settings.prompts.charsCount", { count: previewChars }) }}</span>
        <div class="ml-auto flex flex-wrap items-center gap-1">
          <Button
            v-for="ver in availableVersions"
            :key="ver.id"
            :disabled="saving || editing"
            variant="ghost"
            class="h-auto rounded-md border px-2 py-0.5 text-[11px] font-normal transition-colors"
            :class="
              viewVersion === ver.id
                ? 'border-[color-mix(in_srgb,var(--color-accent)_55%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)] text-[var(--color-txt-strong)] hover:bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)] dark:hover:bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)]'
                : 'border-[var(--color-line)] text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)]'
            "
            :aria-pressed="viewVersion === ver.id"
            @click="selectVersion(ver.id)"
          >
            {{ ver.label }}
          </Button>
        </div>
      </div>
      <p class="m-0 text-[12px] text-[var(--color-mut)]">
        <template v-if="activePreset">{{ versionNote }} </template>{{ t("settings.prompts.autoAppendNote") }}
      </p>
      <Textarea
        v-if="previewId === 'custom'"
        :model-value="customText"
        :disabled="saving"
        :aria-label="t('settings.prompts.editCustom')"
        class="min-h-[260px] rounded-xl border-[var(--color-line)] bg-[var(--color-np-btn-bg)] text-[12px] leading-relaxed"
        :placeholder="t('settings.prompts.customPlaceholder')"
        @input="onCustomInput"
      />
      <Textarea
        v-else-if="editing"
        ref="editor"
        :model-value="draft ?? ''"
        :disabled="saving"
        :aria-label="t('settings.prompts.edit')"
        class="h-[320px] rounded-xl border-[var(--color-line)] bg-[var(--color-np-btn-bg)] p-3 font-[family-name:var(--font-mono)] text-[12px] leading-relaxed"
        @update:model-value="draft = String($event)"
      />
      <pre
        v-else
        class="m-0 max-h-[320px] overflow-auto rounded-xl border border-[var(--color-line)] bg-[var(--color-np-btn-bg)] p-3 font-[family-name:var(--font-mono)] text-[12px] leading-relaxed whitespace-pre-wrap wrap-anywhere text-[var(--color-mut)]"
      >{{ previewText }}</pre>
      <div class="flex flex-wrap items-center gap-1.5">
        <span v-if="feedback" role="status" class="text-xs text-[var(--color-mut)]" :class="{ 'text-destructive!': feedback === 'failed' }">
          {{ t('settings.prompts.' + feedback) }}
        </span>
        <div v-if="activePreset" class="ml-auto flex flex-wrap justify-end gap-1.5">
          <template v-if="editing">
            <Button size="sm" variant="ghost" :disabled="saving" @click="draft = null; feedback = null">{{ t('common.cancel') }}</Button>
            <Button size="sm" :disabled="saving || !draft?.trim() || draft === previewText" @click="saveVersion(draft!)">
              {{ t('common.save') }}
            </Button>
          </template>
          <template v-else>
            <Button v-if="override" size="sm" variant="ghost" :disabled="saving" @click="confirmation = 'reset'">
              {{ t('settings.prompts.reset') }}
            </Button>
            <Button size="sm" variant="outline" :disabled="saving" :title="t('settings.prompts.applyAsCustomTitle')" @click="applyPreviewAsCustom()">
              {{ t("settings.prompts.applyAsCustom") }}
            </Button>
            <Button size="sm" :disabled="saving" @click="editVersion">{{ t('settings.prompts.edit') }}</Button>
          </template>
        </div>
        <Button v-else-if="feedback === 'failed'" size="sm" variant="outline" @click="saveCustom">{{ t("common.retry") }}</Button>
      </div>
      <ConfirmDialog
        :open="!!confirmation"
        :pending="saving"
        :title="t(confirmation === 'reset' ? 'settings.prompts.reset' : 'settings.prompts.overwrite')"
        :description="t(confirmation === 'reset' ? 'settings.prompts.resetHint' : 'settings.prompts.overwriteHint')"
        :confirm-label="t(confirmation === 'reset' ? 'settings.prompts.reset' : 'settings.prompts.overwrite')"
        @update:open="open => { if (!open) confirmation = null }"
        @confirm="confirmation === 'reset' ? saveVersion('') : applyPreviewAsCustom(true)"
      />
    </section>
  </div>
</template>
