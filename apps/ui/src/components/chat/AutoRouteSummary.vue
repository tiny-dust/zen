<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { frameworkLabel } from "@/locales/framework";
import { readAutoRoute } from "@/stores/chat-auto";

const props = defineProps<{ route: unknown; preview?: boolean }>();
const { t } = useI18n();
const decision = computed(() => readAutoRoute(props.route));
const summary = computed(() => {
  const route = decision.value;
  if (!route) return "";
  const models = [route.planModelId, route.modelId].filter(Boolean).join(" → ");
  if (route.planner === "pending") return [models, t("framework.planPending")].join(" · ");
  const label = route.planner === "plan" ? "framework.planDecided"
    : route.planner === "fallback" ? "framework.planFallback"
    : props.preview ? "framework.next" : "framework.autoLabel";
  return [
    t(label),
    frameworkLabel(route.framework, t, "short"),
    models,
    t(route.collaborationEnabled ? "framework.autoTeam" : "framework.autoSolo"),
  ].join(" · ");
});
const reason = computed(() => {
  const route = decision.value;
  if (!route) return "";
  if (route.planner === "pending") return t("framework.planPending");
  if (route.planner === "plan") return t("framework.planReason");
  if (route.planner === "fallback") return t("framework.fallbackReason");
  const rules = route.rules.filter(rule => rule !== "tools" && rule !== "fallback");
  return [t("framework.autoReason." + route.reason),
    ...rules.map(rule => t("model-routing.modelRouting.rule." + rule))].join(" · ");
});
</script>

<template>
  <span
    v-if="decision"
    data-testid="auto-route"
    class="block min-w-0 max-w-full text-xs leading-5 text-[var(--color-mut)] [overflow-wrap:anywhere]"
    :class="preview ? 'text-start' : 'text-end'"
    :title="reason"
  >{{ summary }}<span class="sr-only"> · {{ reason }}</span></span>
</template>
