<script setup lang="ts">
import { storeToRefs } from "pinia";
import { computed, onMounted } from "vue";

import { Tag } from "@/components/ui/tag";
import { useExpertsStore } from "@/stores/experts";
import { useModelsStore } from "@/stores/models";

/**
 * 轨迹里的专家标签：spawnAgent 节点按入参 expertId 从专家表解析名称；
 * 专家配置了模型时一并显示实际模型名。未指定专家或已查不到时不渲染。
 */
const props = defineProps<{ args?: unknown }>();

const expertsStore = useExpertsStore();
const modelsStore = useModelsStore();
const { byId, loaded } = storeToRefs(expertsStore);

onMounted(() => {
  if (!loaded.value) {
    void expertsStore.load();
  }
});

const expertId = computed(() => {
  let args = props.args;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return "";
    }
  }
  if (!args || typeof args !== "object") {
    return "";
  }
  const record = args as Record<string, unknown>;
  for (const key of ["expertId", "expert"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
});

const expert = computed(() => (expertId.value ? byId.value.get(expertId.value) : undefined));

const modelName = computed(() => {
  const ref = expert.value?.model;
  if (!ref) {
    return "";
  }
  const found = modelsStore.findEnabledModel(ref.providerId, ref.modelId);
  return found?.model.name ?? ref.modelId;
});
</script>

<template>
  <Tag size="compact" variant="outline"
    v-if="expert"
    class="max-w-[160px] bg-[var(--color-chip-bg)] text-[var(--color-mut)]"
    :title="modelName ? `${expert.name} · ${modelName}` : expert.name"
  >
    {{ expert.name }}
    <template v-if="modelName"> · {{ modelName }}</template>
  </Tag>
</template>
