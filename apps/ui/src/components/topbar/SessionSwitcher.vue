<script setup lang="ts">
import { IconChevronDown as ChevronDown, IconCheck as Check, IconPlus, IconLoader2 } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { sortGroupsByActivity, sortSessionsByActivity } from "@/lib/workspace-order";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";

import type { SessionRecord } from "@vela/shared";

/**
 * 顶栏中段「会话名 + 下拉切换」：
 * 触发器是当前会话名，浮层列出最近会话，选中即切过去并回到对话页。
 */
const { t } = useI18n();
const chatStore = useChatStore();
const workspaceStore = useWorkspaceStore();
const pending = ref("");
const { sessionName, sessionId } = storeToRefs(chatStore);

/** 最近会话：按工作区活动度 + 组内活动度排序，取前 12 条 */
const recent = computed(() => {
  const groups = sortGroupsByActivity(workspaceStore.groups.filter((group) => !group.archived));
  return groups.flatMap((group) =>
    sortSessionsByActivity(group.sessions.filter((item) => !item.archived))
      .map((record) => ({ record, workspace: group.name })),
  ).slice(0, 12);
});

async function open(record: SessionRecord) {
  pending.value = record.id;
  try {
    // 使用列表已有快照，沿用 chat store 的切换序号。失败或被下一次选择取代时保留原工作区。
    await chatStore.loadSession(record);
    if (pending.value !== record.id) return;
    if (chatStore.sessionId === record.id) {
      workspaceStore.setActive(chatStore.sessionWorkspaceId || "common");
    } else if (!chatStore.lastError) {
      toast.err(t("shell.switchFailed"));
    }
  } catch {
    if (pending.value === record.id) toast.err(t("shell.switchFailed"));
  } finally {
    if (pending.value === record.id) pending.value = "";
  }
}
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <Button
        variant="toolbar"
        size="sm"
        class="h-8 min-w-0 shrink max-w-full justify-start gap-1.5 overflow-hidden rounded-[var(--radius-md)] px-2 text-[13px] font-medium text-[var(--color-txt-strong)]"
        :title="sessionName"
        :aria-label="`${t('shell.switchSession')} · ${sessionName}`"
        :aria-busy="!!pending"
        data-session-switcher
      >
        <span class="min-w-0 truncate">{{ sessionName }}</span>
        <IconLoader2 v-if="pending" class="size-3.5 flex-none motion-safe:animate-spin" aria-hidden="true" />
        <ChevronDown v-else class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" class="w-[min(360px,80vw)]">
      <DropdownMenuLabel class="text-[12px] text-[var(--color-mut)]">
        {{ t("shell.switchSession") }}
      </DropdownMenuLabel>
      <p v-if="!recent.length" class="m-0 px-2 py-1.5 text-[12px] text-[var(--color-dim)]">
        {{ t("shell.noSessions") }}
      </p>
      <DropdownMenuItem
        v-for="{ record: item, workspace } in recent"
        :key="item.id"
        class="gap-2 text-[13px]"
        :class="item.id === sessionId ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]' : ''"
        :aria-current="item.id === sessionId ? 'true' : undefined"
        :title="`${workspace} · ${item.title}`"
        @select="open(item)"
      >
        <span class="min-w-0 flex-1 truncate">{{ item.title }}</span>
        <span class="max-w-[34%] truncate text-[12px] text-[var(--color-mut)]">{{ workspace }}</span>
        <Check v-if="item.id === sessionId" aria-hidden="true" />
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem class="text-[13px]" @select="chatStore.newTask()">
        <IconPlus aria-hidden="true" />
        {{ t("shell.newChat") }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
