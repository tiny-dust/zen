<script setup lang="ts">
import { IconBug, IconCode, IconLayoutDashboard } from "@tabler/icons-vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";

const emit = defineEmits<{ choose: [prompt: string] }>();
const { t } = useI18n();
const starters = [
  { key: "code", icon: IconCode },
  { key: "debug", icon: IconBug },
  { key: "design", icon: IconLayoutDashboard },
] as const;
</script>

<template>
  <div class="chat-starters" role="group" :aria-label="t('chat.starters.label')">
    <Button
      v-for="item in starters" :key="item.key" variant="outline" size="sm" type="button"
      :title="t('chat.starters.' + item.key + 'Prompt')"
      @click="emit('choose', t('chat.starters.' + item.key + 'Prompt'))"
    >
      <component :is="item.icon" aria-hidden="true" />
      {{ t('chat.starters.' + item.key) }}
    </Button>
  </div>
</template>

<style scoped>
.chat-starters { display:flex; flex-wrap:wrap; justify-content:center; gap:8px; margin: 16px auto 12px; }
.chat-starters button { height:32px; border-radius:var(--starter-radius); font-size:var(--font-size-xs); color:var(--color-mut); gap:6px; }
.chat-starters button:hover { color:var(--color-txt-strong); }
@container conversation (max-height: 520px) or (max-width: 360px) {
  .chat-starters { display:none; }
}
</style>
