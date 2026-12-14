<script setup lang="ts">
import { IconDatabase } from "@tabler/icons-vue";
import { shallowRef } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import SectionHeader from "@/components/settings/sections/SectionHeader.vue";

const { t } = useI18n();
const clearing = shallowRef(false);
const result = shallowRef<"success" | "error" | null>(null);

async function clearCache() {
  if (clearing.value) {
    return;
  }
  clearing.value = true;
  result.value = null;
  try {
    const response = await window.vela?.cache.clearTemporary();
    result.value = response?.ok ? "success" : "error";
  } catch {
    result.value = "error";
  } finally {
    clearing.value = false;
  }
}
</script>

<template>
  <section id="set-general-cache" class="flex flex-col gap-3 border-t border-[var(--color-line)] pt-6">
    <SectionHeader :icon="IconDatabase" :title="t('settings.cache.title')" :desc="t('settings.cache.description')">
      <template #actions>
        <Button variant="outline" :disabled="clearing" @click="clearCache">
          {{ clearing ? t("settings.cache.clearing") : t("settings.cache.clear") }}
        </Button>
      </template>
    </SectionHeader>
    <p
      v-if="result"
      class="m-0 text-[13px]"
      :class="result === 'error' ? 'text-[var(--color-err)]' : 'text-[var(--color-add)]'"
      role="status"
    >
      {{ result === "error" ? t("settings.cache.failed") : t("settings.cache.cleared") }}
    </p>
  </section>
</template>
