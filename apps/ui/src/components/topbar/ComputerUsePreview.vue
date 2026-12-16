<script setup lang="ts">
import { IconPointerFilled } from "@tabler/icons-vue";
import type { ComputerUseSessionState } from "@vela/shared";
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";

const props = defineProps<{ session: ComputerUseSessionState }>();
const { t } = useI18n();
const image = ref("");
// Mounted only while the menu is open. A late thumbnail never replaces a newer window.
watch(() => [props.session.id, props.session.previewId] as const, async ([id, token], _, onCleanup) => {
  let expired = false;
  onCleanup(() => { expired = true; });
  if (!token) { image.value = ""; return; }
  const result = await window.vela?.cua?.preview?.(id, token).catch(() => null);
  if (!expired) image.value = result ?? "";
}, { immediate: true });
</script>

<template>
  <div v-if="image || session.pointer" class="mt-1.5 mb-1">
    <div v-if="image" class="relative mx-auto w-fit max-w-full">
      <img class="block max-h-[min(24vh,170px)] max-w-full rounded-md" :src="image" :alt="t('computerUse.preview')" />
      <IconPointerFilled v-if="session.pointer" aria-hidden="true"
        class="virtual-pointer pointer-events-none absolute size-4 text-[var(--color-accent)]"
        :style="{ left: session.pointer.x / session.pointer.width * 100 + '%', top: session.pointer.y / session.pointer.height * 100 + '%' }" />
    </div>
    <div v-if="session.pointer" class="mt-1 flex items-center gap-1 text-[11px] text-[var(--color-mut)]">
      <IconPointerFilled class="size-3 text-[var(--color-accent)]" aria-hidden="true" />
      {{ t("computerUse.pointer") }}
      <span class="ml-auto font-mono tabular-nums">{{ Math.round(session.pointer.x) }}, {{ Math.round(session.pointer.y) }}</span>
    </div>
  </div>
</template>

<style scoped>
.virtual-pointer {
  transform: translate(-15%, -15%);
  stroke: var(--color-card);
  stroke-width: 1.5px;
}
@media (prefers-reduced-motion: no-preference) {
  .virtual-pointer { transition: left 140ms ease-out, top 140ms ease-out; }
}
</style>
