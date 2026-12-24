<script setup lang="ts">
import { IconBug, IconLayoutGrid, IconPuzzle, IconRoute } from "@tabler/icons-vue";
import FeatureIcon, { type FeatureIconName } from "@/components/icon/FeatureIcon.vue";
import type { RightPanelKind } from "@/stores/right-panel";

defineProps<{ kind: RightPanelKind }>();

const features = {
  files: "file", browser: "browser", git: "git", agents: "agent", terminals: "terminal",
  services: "service", workspace: "workspace", skill: "tool", external: "session",
  trace: "trace", "side-chat": "chat", discussion: "chat",
} satisfies Partial<Record<RightPanelKind, FeatureIconName>>;
</script>

<template>
  <IconPuzzle v-if="kind.startsWith('plugin:')" aria-hidden="true" />
  <IconBug v-else-if="kind === 'errors'" class="text-[var(--color-err)]" aria-hidden="true" />
  <IconLayoutGrid v-else-if="kind === 'home'" aria-hidden="true" />
  <IconRoute v-else-if="kind === 'workflow'" class="text-[var(--color-accent)]" aria-hidden="true" />
  <FeatureIcon v-else :name="features[kind as keyof typeof features] ?? 'tool'" />
</template>
