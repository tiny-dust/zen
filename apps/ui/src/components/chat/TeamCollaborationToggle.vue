<script setup lang="ts">
import { IconUsersGroup } from "@tabler/icons-vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chat";

defineProps<{ compact?: boolean }>();
const chat = useChatStore();
const { t } = useI18n();
</script>

<template>
  <Button
    type="button"
    variant="ghost"
    role="switch"
    :aria-checked="chat.collaborationEnabled"
    :aria-label="t('teamCollaboration.title')"
    :title="t(chat.sessionRuntimeCli ? 'teamCollaboration.cliUnavailable' : chat.isRunning ? 'teamCollaboration.nextRun' : 'teamCollaboration.hint')"
    :disabled="!!chat.sessionRuntimeCli"
    class="h-7 shrink-0 gap-1 rounded-md px-1.5 text-[12px] leading-4"
    :class="chat.collaborationEnabled ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]' : 'text-[var(--color-mut)]'"
    data-testid="team-collaboration-toggle"
    @click="chat.setCollaborationEnabled(!chat.collaborationEnabled)"
  >
    <IconUsersGroup class="size-3.5 shrink-0" aria-hidden="true" />
    <span v-if="!compact">{{ t('teamCollaboration.short') }}</span>
    <span class="sr-only">{{ t(chat.collaborationEnabled ? 'teamCollaboration.enabled' : 'teamCollaboration.disabled') }}</span>
  </Button>
</template>
