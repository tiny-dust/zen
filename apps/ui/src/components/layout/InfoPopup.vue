<script setup lang="ts">
import { storeToRefs } from "pinia";
import { shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";

import SessionInfoPanel from "@/components/session/SessionInfoPanel.vue";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useLayoutStore } from "@/stores/layout";

const layoutStore = useLayoutStore();
const { infoOpen } = storeToRefs(layoutStore);
const { t } = useI18n();
const anchor = shallowRef<HTMLElement | null>(null);
let returnToTrigger = true;
watch(infoOpen, (open) => {
  if (open) {
    anchor.value = document.querySelector<HTMLElement>("[data-session-info-trigger]");
    returnToTrigger = true;
  }
});
function interactOutside(event: CustomEvent<{ originalEvent: Event }>) {
  const target = event.detail.originalEvent.target;
  // The virtual anchor lives in the titlebar. Its own click toggles the card.
  if (target instanceof Node && anchor.value?.contains(target)) event.preventDefault();
  else returnToTrigger = false;
}
function restoreFocus(event: Event) {
  event.preventDefault();
  if (returnToTrigger) anchor.value?.focus({ preventScroll: true });
}
</script>

<template>
  <Popover v-model:open="infoOpen">
    <PopoverAnchor :reference="anchor ?? undefined" />
    <PopoverContent
      align="end"
      :side-offset="8"
      :collision-padding="12"
      class="block max-h-[min(720px,var(--reka-popover-content-available-height))] w-[min(360px,calc(100vw-24px))] overflow-y-auto rounded-[var(--radius-lg)] border-[var(--color-line)] bg-[var(--color-popover)] p-0"
      :aria-label="t('shell.sessionInfo')"
      @close-auto-focus="restoreFocus"
      @interact-outside="interactOutside"
    >
      <SessionInfoPanel embedded />
    </PopoverContent>
  </Popover>
</template>
