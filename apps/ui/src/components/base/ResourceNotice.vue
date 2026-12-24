<script setup lang="ts">
import type { Component } from "vue";

defineProps<{ icon: Component; title: string; description?: string }>();
</script>

<template>
  <div class="resource-notice">
    <span class="notice-symbol" aria-hidden="true"><component :is="icon" :size="24" /></span>
    <div role="status">
      <p class="font-medium text-[var(--color-txt-strong)]">{{ title }}</p>
      <p v-if="description" class="mt-1.5 text-[length:var(--font-size-xs)]">{{ description }}</p>
    </div>
    <slot />
  </div>
</template>

<style scoped>
.resource-notice {
  display:flex; flex-direction:column; align-items:center; justify-content:center;
  padding:clamp(22px, 7vh, 72px) 14px; gap:14px; text-align:center;
  font-size:var(--font-size-sm); color:var(--color-mut); line-height:1.6;
  overflow-wrap:anywhere; text-wrap:balance;
}
.notice-symbol {
  display:grid; place-items:center; width:52px; height:52px;
  color:var(--color-accent); background:var(--color-sunken);
  border-radius:var(--radius-lg); box-shadow:var(--surface-lift);
}
</style>
