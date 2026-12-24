<script setup lang="ts">
import { IconChevronDown as ChevronDown, IconFolderOpen as FolderOpen, IconLoader2 } from "@tabler/icons-vue";
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";

import type { DesktopOpener } from "@/types/zen-api";

const chatStore = useChatStore();
const workspaceStore = useWorkspaceStore();
const { t } = useI18n();

const openers = ref<DesktopOpener[]>([]);
const busyId = ref("");
const lastOpened = ref("");

const workdir = computed(() => workspaceStore.pathOf(chatStore.sessionWorkspaceId));
const opener = computed(() => openers.value.find(item => item.id === lastOpened.value) ?? openers.value[0]);
const label = computed(() => opener.value && workdir.value
  ? t("shell.openIn", { app: opener.value.label }) : t("shell.openLocation"));

onMounted(async () => {
  if (!window.vela?.shell) {
    return;
  }
  openers.value = await window.vela.shell.listOpeners().catch(() => []);
});

async function openWith(id: string) {
  const path = workdir.value;
  const zen = window.vela;
  if (!path || !zen?.shell || busyId.value) {
    return;
  }
  busyId.value = id;
  try {
    const result = await zen.shell.openWith(id, path);
    if (result.ok) lastOpened.value = id;
    else toast.err(result.error || t("shell.openFailed"));
  } catch (error) {
    toast.err(error instanceof Error ? error.message : t("shell.openFailed"));
  } finally {
    busyId.value = "";
  }
}
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <Button
        variant="toolbar"
        size="sm"
        class="open-with h-7 gap-1 px-2 text-[12px] font-normal"
        :aria-label="label"
        :aria-busy="!!busyId"
        :disabled="!workdir || !!busyId"
        :title="workdir || t('shell.openLocation')"
      >
        <IconLoader2 v-if="busyId" class="size-3.5 flex-none motion-safe:animate-spin" aria-hidden="true" />
        <img v-else-if="opener?.icon && workdir" :src="opener.icon" alt="" class="size-4 flex-none object-contain" />
        <FolderOpen v-else class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
        <span class="open-label max-w-36 truncate">{{ label }}</span>
        <ChevronDown class="size-3 flex-none text-[var(--color-dim)]" aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="min-w-[180px]">
      <DropdownMenuLabel v-if="workdir" class="max-w-72 truncate text-[12px] font-normal text-[var(--color-mut)]" :title="workdir">
        <bdi dir="ltr">{{ workdir }}</bdi>
      </DropdownMenuLabel>
      <DropdownMenuItem
        v-for="item in openers"
        :key="item.id"
        class="gap-2"
        @select="openWith(item.id)"
      >
        <img
          v-if="item.icon"
          :src="item.icon"
          alt=""
          class="size-4 flex-none object-contain"
        />
        <span
          v-else
          class="flex size-4 flex-none items-center justify-center rounded-[3px] bg-[var(--color-chip-bg)] text-[10px] text-[var(--color-dim)]"
          aria-hidden="true"
        >
          {{ item.label.slice(0, 1) }}
        </span>
        <span>{{ item.label }}</span>
      </DropdownMenuItem>
      <DropdownMenuItem v-if="!openers.length" disabled>
        {{ t("shell.noOpeners") }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<style scoped>
@container title-center (max-width: 490px) {
  .open-label { display: none; }
  .open-with { padding-inline: var(--space-1); }
}
</style>
