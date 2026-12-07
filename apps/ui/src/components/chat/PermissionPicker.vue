<script setup lang="ts">
import { storeToRefs } from "pinia";
import { ref } from "vue";
import { useI18n } from "vue-i18n";

import PermissionIcon from "@/components/brand/PermissionIcon.vue";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAgentStore } from "@/stores/agent";

import type { PermissionMode } from "@zen/shared";
import { PERMISSION_MODES } from "@zen/shared";

defineProps<{
  /** 小屏底栏：只显示三态自绘 icon，标签进 title */
  compact?: boolean;
}>();

const { t } = useI18n();
const agentStore = useAgentStore();
const { permissionMode, permissionLabel } = storeToRefs(agentStore);

const permissionModes = PERMISSION_MODES;

async function setPermissionMode(mode: unknown) {
  await agentStore.updateSettings({ permissionMode: mode as PermissionMode });
}

/** 下拉受控打开：斜杠命令 /mode 需要程序化唤起同一个菜单 */
const menuOpen = ref(false);
defineExpose({
  openPanel: () => {
    menuOpen.value = true;
  },
});
</script>

<template>
  <!-- 权限：宽屏文字+图标，小屏仅三态自绘 icon -->
  <DropdownMenu :open="menuOpen" @update:open="(value: boolean) => (menuOpen = value)">
    <DropdownMenuTrigger as-child>
      <Button
        variant="ghost"
        class="items-center rounded-lg text-[var(--color-mut)] transition-colors hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)]"
        :class="compact ? 'size-7 justify-center' : 'h-7 gap-1 px-2'"
        :aria-label="t('chat.permission.select')"
        :title="t('chat.permission.label', { label: permissionLabel })"
      >
        <PermissionIcon :mode="permissionMode" :size="18" class="flex-none" />
        <span v-if="!compact" class="whitespace-nowrap text-[11px] font-normal">{{ permissionLabel }}</span>
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="w-72">
      <DropdownMenuRadioGroup
        :model-value="permissionMode"
        @update:model-value="setPermissionMode"
      >
        <DropdownMenuRadioItem
          v-for="mode in permissionModes"
          :key="mode.id"
          :value="mode.id"
          class="items-start gap-2 py-1.5"
        >
          <PermissionIcon
            :mode="mode.id"
            class="mt-0.5 size-4 flex-none"
          />
          <div class="flex min-w-0 flex-col gap-0.5">
            <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">
              {{ mode.label }}
            </span>
            <span class="text-[11px] leading-relaxed text-[var(--color-mut)]">
              {{ mode.description }}
            </span>
          </div>
        </DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
