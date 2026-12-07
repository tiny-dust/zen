<script setup lang="ts">
import { IconCheck as Check, IconFolderOpen as FolderOpen, IconWorld as Globe, IconPlus as Plus } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";

defineProps<{
  /** 小屏底栏：只显示目录 icon，完整名称进 title */
  compact?: boolean;
}>();

const { t } = useI18n();
const chatStore = useChatStore();
const workspaceStore = useWorkspaceStore();
const { sessionWorkspaceId } = storeToRefs(chatStore);
const { groups } = storeToRefs(workspaceStore);

const workspaceGroups = computed(() =>
  groups.value.filter((item) => !item.archived && item.kind === "workspace"),
);

const currentName = computed(() => {
  if (sessionWorkspaceId.value === workspaceStore.COMMON_ID) {
    return t("chat.workspace.commonArea");
  }
  return (
    groups.value.find((item) => item.id === sessionWorkspaceId.value)?.name || t("chat.workspace.commonArea")
  );
});

async function pick(id: string) {
  try {
    await chatStore.setSessionWorkspace(id);
  } catch (error) {
    toast.err(error instanceof Error ? error.message : String(error));
  }
}

async function onCreateWorkspace() {
  if (await workspaceStore.create()) {
    pick(workspaceStore.activeId);
  }
}
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <Button
        variant="ghost"
        class="flex-none items-center rounded-lg text-[var(--color-mut)] transition-colors hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)]"
        :class="compact ? 'size-7 justify-center' : 'h-7 max-w-[180px] gap-1 px-1.5'"
        :title="t('chat.workspace.runDirectory', { name: currentName })"
        :aria-label="t('chat.workspace.runDirectory', { name: currentName })"
      >
        <Globe
          v-if="sessionWorkspaceId === workspaceStore.COMMON_ID"
          class="size-[18px] flex-none"
        />
        <FolderOpen v-else class="size-[18px] flex-none" />
        <span v-if="!compact" class="truncate text-[11px] font-normal">{{ currentName }}</span>
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" class="w-72">
      <DropdownMenuLabel class="text-[11px] text-[var(--color-dim)]">
        {{ t("chat.workspace.hint") }}
      </DropdownMenuLabel>
      <DropdownMenuItem
        class="items-center gap-2"
        :data-active="sessionWorkspaceId === workspaceStore.COMMON_ID"
        @select="pick(workspaceStore.COMMON_ID)"
      >
        <Globe class="size-3.5 flex-none text-[var(--color-mut)]" />
        <span class="min-w-0 flex-1 truncate text-[12px]">{{ t("chat.workspace.commonArea") }}</span>
        <Check
          v-if="sessionWorkspaceId === workspaceStore.COMMON_ID"
          class="size-3.5 flex-none text-[var(--color-accent)]"
        />
      </DropdownMenuItem>
      <DropdownMenuItem
        v-for="group in workspaceGroups"
        :key="group.id"
        class="items-center gap-2"
        @select="pick(group.id)"
      >
        <FolderOpen class="size-3.5 flex-none text-[var(--color-mut)]" />
        <span class="flex min-w-0 flex-1 flex-col items-start">
          <span class="w-full truncate text-[12px] font-medium text-[var(--color-txt-strong)]">
            {{ group.name }}
          </span>
          <span
            class="w-full truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--color-dim)]"
          >
            {{ group.path }}
          </span>
        </span>
        <Check
          v-if="sessionWorkspaceId === group.id"
          class="size-3.5 flex-none text-[var(--color-accent)]"
        />
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem class="gap-2" @select="onCreateWorkspace">
        <Plus class="size-3.5" />
        <span class="text-[12px]">{{ t("chat.workspace.add") }}</span>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
