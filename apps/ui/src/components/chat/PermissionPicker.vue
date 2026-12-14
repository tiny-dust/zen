<script setup lang="ts">
import { ChevronDown } from "@lucide/vue";
import { storeToRefs } from "pinia";
import { ref } from "vue";
import { useI18n } from "vue-i18n";

import PermissionIcon from "@/components/brand/PermissionIcon.vue";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useAgentStore } from "@/stores/agent";

import type { PermissionMode } from "@vela/shared";
import { PERMISSION_MODES } from "@vela/shared";

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false });
const emit = defineEmits<{ closed: [] }>();
const { t } = useI18n();
const agentStore = useAgentStore();
const { permissionMode, permissionLabel } = storeToRefs(agentStore);
const open = ref(false);
const saving = ref(false);
const error = ref("");

async function setPermissionMode(mode: PermissionMode) {
  if (saving.value) return;
  error.value = "";
  if (mode === permissionMode.value) {
    open.value = false;
    return;
  }
  saving.value = true;
  try {
    // Read the same persisted setting as Settings; only show the new mode after save succeeds.
    await agentStore.updateSettings({ permissionMode: mode });
    open.value = false;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("common.error");
  } finally {
    saving.value = false;
  }
}

function restoreFocus(event: Event) {
  event.preventDefault();
  emit("closed");
}

/** /mode and the footer button open the same anchored selector. */
defineExpose({ openPanel: () => { error.value = ""; open.value = true; } });
</script>

<template>
  <DropdownMenu v-model:open="open" :modal="false">
    <DropdownMenuTrigger as-child>
      <Button
        data-testid="composer-permission-picker"
        variant="ghost"
        size="xs"
        class="min-w-0 flex-none gap-1 rounded-lg text-[12px] font-normal text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]"
        :class="compact ? 'size-7 px-0' : 'h-7 px-1.5'"
        :aria-label="t('chat.permission.label', { label: permissionLabel })"
        :title="t('chat.permission.label', { label: permissionLabel })"
        :disabled="saving"
      >
        <PermissionIcon :mode="permissionMode" class="size-4 shrink-0" aria-hidden="true" />
        <span v-if="!compact" class="truncate">{{ permissionLabel }}</span>
        <ChevronDown v-if="!compact" class="size-3 shrink-0" aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent
      side="top"
      align="start"
      :side-offset="8"
      class="w-80 p-1.5"
      :aria-label="t('chat.permission.select')"
      data-testid="composer-permission-menu"
      @close-auto-focus="restoreFocus"
    >
      <DropdownMenuLabel class="px-2 py-1 text-[12px]">{{ t("chat.permission.scope") }}</DropdownMenuLabel>
      <p class="m-0 px-2 pb-2 text-[12px] leading-[18px] text-[var(--color-mut)]">{{ t("chat.permission.effect") }}</p>
      <DropdownMenuRadioGroup :model-value="permissionMode" :aria-busy="saving">
        <DropdownMenuRadioItem
          v-for="mode in PERMISSION_MODES"
          :key="mode.id"
          :value="mode.id"
          :disabled="saving"
          class="items-start gap-2 py-2 whitespace-normal"
          @select.prevent="setPermissionMode(mode.id)"
        >
          <PermissionIcon :mode="mode.id" class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span class="flex min-w-0 flex-col gap-0.5">
            <span class="text-[13px] font-medium text-[var(--color-txt-strong)]">{{ mode.label }}</span>
            <span class="text-[12px] font-normal text-[var(--color-mut)]">{{ mode.description }}</span>
          </span>
        </DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
      <p v-if="error" role="alert" class="m-0 px-2 py-1.5 text-[12px] text-[var(--color-err)]">{{ error }}</p>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
