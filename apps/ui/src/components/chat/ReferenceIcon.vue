<script setup lang="ts">
import { computed, watch } from "vue";
import { IconApps, IconBrowser, IconFolder, IconWorld } from "@tabler/icons-vue";
import { loadLocalApps, localApps, type ComposerReference } from "@/lib/composer-references";

const props = defineProps<{ reference: ComposerReference }>();
const icon = computed(() => props.reference.kind === "computer-use"
  ? localApps.value.find(app => app.id === props.reference.target)?.icon : "");
watch(() => props.reference.kind, kind => {
  if (kind === "computer-use" && !localApps.value.length) void loadLocalApps().catch(() => {});
}, { immediate: true });
</script>

<template>
  <img v-if="icon?.startsWith('data:image/png;base64,')" :src="icon" class="size-4 shrink-0 object-contain" draggable="false" alt="" />
  <IconApps v-else-if="reference.kind === 'computer-use'" aria-hidden="true" />
  <IconFolder v-else-if="reference.kind === 'folder'" aria-hidden="true" />
  <IconBrowser v-else-if="reference.kind === 'browser-tab'" aria-hidden="true" />
  <IconWorld v-else aria-hidden="true" />
</template>
