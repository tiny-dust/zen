<script setup lang="ts">
import { IconActivity as Activity, IconLoader2 as LoaderCircle } from "@tabler/icons-vue";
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
import { openSessionById } from "@/lib/open-session";
import { useSessionStatusStore } from "@/stores/session-status";
import { useWorkbenchPageStore } from "@/stores/workbench-page";
import { useWorkspaceStore } from "@/stores/workspace";

/**
 * 顶栏左段「系统信息」：
 * 触发器常显在跑数量，浮层列出进行中的会话，底部跳 Agent 看板。
 */
const { t } = useI18n();
const statusStore = useSessionStatusStore();
const workspaceStore = useWorkspaceStore();
const pageStore = useWorkbenchPageStore();
const { byId } = storeToRefs(statusStore);
const opening = ref(false);

async function jumpToAgent(id: string) {
  if (opening.value) return;
  opening.value = true;
  try {
    if (!await openSessionById(id)) toast.err(t("shell.switchFailed"));
  } catch {
    toast.err(t("shell.switchFailed"));
  } finally {
    opening.value = false;
  }
}

const running = computed(() => {
  const titles = new Map<string, string>();
  for (const group of workspaceStore.groups) {
    for (const session of group.sessions) {
      if (!session.archived) {
        titles.set(session.id, session.title);
      }
    }
  }
  return Object.entries(byId.value)
    .filter(([, status]) => status === "running")
    .map(([id]) => ({ id, title: titles.get(id) ?? id }));
});

const label = computed(() =>
  running.value.length ? t("shell.agentsRunning", { n: running.value.length }) : t("shell.agentsIdle"),
);
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <Button
        variant="toolbar"
        size="sm"
        class="agent-status h-7 min-w-7 shrink gap-1.5 rounded-full px-2 text-[12px] font-normal tabular-nums"
        :class="{ 'is-running': running.length }"
        :aria-busy="opening"
        :aria-label="label"
        :title="label"
      >
        <LoaderCircle v-if="opening" class="size-3.5 flex-none motion-safe:animate-spin" aria-hidden="true" />
        <Activity v-else class="size-3.5 flex-none" aria-hidden="true" />
        <span class="agent-label truncate">{{ label }}</span>
        <span v-if="running.length" class="agent-count">{{ running.length }}</span>
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" class="w-[288px] p-2">
      <DropdownMenuLabel class="px-1.5 text-[12px] text-[var(--color-mut)]">
        {{ t("shell.systemInfoTitle") }}
      </DropdownMenuLabel>
      <p v-if="!running.length" class="m-0 px-1.5 py-2 text-[12px] text-[var(--color-dim)]">
        {{ t("shell.systemInfoEmpty") }}
      </p>
      <DropdownMenuItem v-for="item in running" :key="item.id" class="gap-2 text-[12px]" :title="item.title" :disabled="opening" @select="jumpToAgent(item.id)">
        <LoaderCircle class="size-3.5 flex-none motion-safe:animate-spin text-[var(--agent-success)]" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate">{{ item.title }}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem class="gap-2 text-[12px]" @select="pageStore.open('fleet')">
        {{ t("shell.systemInfoOpenBoard") }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<style scoped>
.agent-status.is-running {
  flex-shrink: 0;
  background: color-mix(in srgb, var(--agent-success) 10%, transparent);
  color: var(--color-txt-strong);
}
.is-running svg { color: var(--agent-success); }
.agent-count { display: none; }
@container title-left (max-width: 290px) {
  .agent-label { display: none; }
  .agent-count { display: inline; }
}
@container title-center (max-width: 600px) {
  .agent-label { display: none; }
  .agent-count { display: inline; }
}
</style>
