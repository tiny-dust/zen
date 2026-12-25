<script setup lang="ts">
import { computed, onMounted, useId, watch } from "vue";
import { useI18n } from "vue-i18n";

import { LOCAL_FRAMEWORKS } from "@vela/shared";
import { frameworkLabel } from "@/locales/framework";
import { Label } from "@/components/ui/label";
import { FieldSelect } from "@/components/ui/select";
import { useModelsStore } from "@/stores/models";

import type { LocalFrameworkId, TaskRunSelection, TaskToolClass } from "@vela/shared";

const props = defineProps<{ modelValue: TaskRunSelection; tools: TaskToolClass[] }>();
const emit = defineEmits<{
  "update:modelValue": [selection: TaskRunSelection];
  issue: [message: string];
}>();
const { t } = useI18n();
const models = useModelsStore();
const id = useId();
const frameworks = computed(() => LOCAL_FRAMEWORKS.map((value) => ({ value, label: frameworkLabel(value, t, "short") })));
const sdk = computed(() => props.modelValue.framework !== "vela");
const options = computed(() =>
  models.enabledModels
    .filter(({ provider, model }) =>
      !sdk.value || (provider.authMode !== "chatgpt-oauth" && model.capabilities?.toolCall === true),
    )
    .map(({ provider, model }) => ({
      value: JSON.stringify([provider.id, model.id]),
      label: t("settings.models.phaseOptionLabel", { provider: provider.name, model: model.name }),
      providerId: provider.id,
      model: model.id,
    })),
);
const selected = computed(() => options.value.find((option) =>
  option.providerId === props.modelValue.providerId && option.model === props.modelValue.model,
));
const shellConflict = computed(() => sdk.value && props.tools.includes("shell"));
const issue = computed(() => {
  if (shellConflict.value) return t("taskFramework.shell");
  if (selected.value) return "";
  if (sdk.value && !options.value.length) return t("taskFramework.noCompatible");
  if (props.modelValue.model || props.modelValue.providerId) return t("taskFramework.unavailable");
  return sdk.value ? t("taskFramework.selectModel") : "";
});
watch(issue, (message) => emit("issue", message), { immediate: true });

// 仅在新建时带入一次，修改全局模型或停用供应商都不能重写待确认的选择。
onMounted(() => {
  if (sdk.value || props.modelValue.providerId || props.modelValue.model) return;
  const { providerId, modelId } = models.selection;
  const current = models.findEnabledModel(providerId, modelId);
  if (current) {
    emit("update:modelValue", { framework: "vela", providerId: current.provider.id, model: current.model.id });
  }
});

function setFramework(framework: LocalFrameworkId) {
  emit("update:modelValue", { ...props.modelValue, framework });
}

function setModel(value: string | undefined) {
  const option = options.value.find((item) => item.value === value);
  if (option) {
    emit("update:modelValue", {
      framework: props.modelValue.framework,
      providerId: option.providerId,
      model: option.model,
    });
  }
}
</script>

<template>
  <div class="flex flex-wrap gap-x-2 gap-y-1.5">
    <div class="flex min-w-0 flex-[1_1_180px] flex-col gap-1">
      <Label :for="id" class="text-[12px] text-[var(--color-mut)]">{{ t("framework.title") }}</Label>
      <FieldSelect
        :id="id"
        class="w-full text-[13px]"
        data-testid="task-framework"
        :model-value="modelValue.framework"
        :options="frameworks"
        :aria-invalid="shellConflict || undefined"
        :aria-describedby="shellConflict ? id + '-issue' : undefined"
        @update:model-value="setFramework"
      />
    </div>
    <div class="flex min-w-0 flex-[2_1_220px] flex-col gap-1">
      <Label :for="id + '-model'" class="text-[12px] text-[var(--color-mut)]">{{ t("taskFramework.model") }}</Label>
      <FieldSelect
        :id="id + '-model'"
        class="w-full text-[13px]"
        data-testid="task-framework-model"
        :model-value="selected?.value"
        :options="options"
        :placeholder="t(sdk || modelValue.model ? 'taskFramework.choose' : 'taskFramework.defaultModel')"
        :disabled="!options.length"
        :aria-invalid="(!shellConflict && !!issue) || undefined"
        :aria-describedby="!shellConflict && issue ? id + '-issue' : undefined"
        @update:model-value="setModel"
      />
    </div>
    <p v-if="issue" :id="id + '-issue'" role="status" class="m-0 w-full text-[11px] text-[var(--color-err)]">
      {{ issue }}
    </p>
  </div>
</template>
