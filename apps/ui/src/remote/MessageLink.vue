<script setup lang="ts">
import { computed } from "vue";
import type { MarkdownComponentProps } from "vue-stream-markdown";
import { useSanitizers } from "vue-stream-markdown";

const props = defineProps<MarkdownComponentProps>();

const href = computed(() => String(props.node[1].href ?? ""));
const external = computed(() => /^(https?:)?\/\//i.test(href.value));
const { transformedUrl, isHardenUrl } = useSanitizers({ url: href });
</script>

<template>
  <a
    v-if="transformedUrl && !isHardenUrl"
    class="message-link"
    :href="transformedUrl"
    :rel="external ? 'noopener noreferrer' : undefined"
    :target="external ? '_blank' : undefined"
  ><slot /></a>
  <template v-else><slot /></template>
</template>

<style scoped>
.message-link {
  color: var(--color-link);
  text-decoration: underline;
  overflow-wrap: anywhere;
}
</style>
