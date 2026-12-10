<script setup lang="ts">
import { IconChecklist as Checklist, IconFolders as Folders, IconGlobe as Globe, IconMessageQuestion as MessageQuestion, IconSettings as Settings } from "@tabler/icons-vue";
import type { Component } from "vue";

import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";

defineProps<{
  items: Array<{ id: string; label: string; badge?: number }>;
  active: string;
}>();

const emit = defineEmits<{ select: [id: string] }>();

const icons: Record<string, Component> = {
  common: Globe,
  workspace: Folders,
  workspaces: Folders,
  tasks: Checklist,
  asks: MessageQuestion,
  settings: Settings,
};

function badgeText(count: number) {
  return count > 99 ? "99+" : String(count);
}
</script>

<template>
  <nav class="remote-tabbar" aria-label="主导航">
    <div class="remote-tabbar-glass remote-glass">
      <Button
        v-for="item in items"
        :key="item.id"
        variant="ghost"
        class="remote-tab h-auto flex-1 flex-col gap-1 rounded-full px-1 text-[11px] font-medium hover:bg-transparent"
        :class="{ 'is-active': item.id === active }"
        :aria-current="item.id === active ? 'page' : undefined"
        :aria-label="item.badge ? `${item.label}，${item.badge} 项待处理` : undefined"
        @click="emit('select', item.id)"
      >
        <span class="remote-tab-plate remote-glass-chip" aria-hidden="true"></span>
        <span class="remote-tab-icon" aria-hidden="true">
          <component :is="icons[item.id] ?? Globe" />
        </span>
        <span class="remote-tab-label">{{ item.label }}</span>
        <Tag
                size="compact"
          v-if="item.badge && item.badge > 0"
          class="remote-tab-badge min-w-4 border-0 tabular-nums"
          aria-hidden="true"
        >{{ badgeText(item.badge) }}</Tag>
      </Button>
    </div>
  </nav>
</template>

<style scoped>
.remote-tabbar {
  position: fixed;
  inset-inline: 0;
  bottom: 0;
  z-index: var(--z-overlay);
  display: flex;
  justify-content: center;
  padding: 0 14px calc(10px + env(safe-area-inset-bottom));
  pointer-events: none;
}
.remote-tabbar-glass {
  display: flex;
  gap: 2px;
  width: 100%;
  max-width: 460px;
  padding: 5px;
  border-radius: 999px;
  pointer-events: auto;
}
.remote-tab { position: relative; min-height: 52px; color: var(--color-mut); transition: color var(--motion-fast) var(--ease-out); }
.remote-tab:hover { color: var(--color-txt-strong); }
.remote-tab.is-active { color: var(--color-txt-strong); }
.remote-tab-plate {
  position: absolute;
  inset: 3px;
  display: none;
  border-radius: 999px;
  pointer-events: none;
}
.remote-tab.is-active .remote-tab-plate { display: block; }
.remote-tab-icon,
.remote-tab-label,
.remote-tab-badge { position: relative; z-index: 1; }
.remote-tab-icon { display: flex; }
.remote-tab-icon :deep(svg) { width: 18px; height: 18px; }
.remote-tab-label { line-height: 1.2; }
.remote-tab-badge {
  position: absolute;
  top: 3px;
  right: 8px;
  z-index: 2;
  background: var(--color-accent);
  color: var(--color-accent-fg);
}
</style>
