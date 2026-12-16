<script setup lang="ts">
import { IconUsersGroup } from "@tabler/icons-vue";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import DiscussionSection from "@/components/session/DiscussionSection.vue";
import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import { Tag } from "@/components/ui/tag";
import { useChatStore } from "@/stores/chat";

import type { SessionTeam } from "@vela/shared";

const chat = useChatStore();
const { t } = useI18n();
const open = ref(true);
const teams = ref<SessionTeam[]>([]);
const error = ref("");
const hasDiscussions = ref(false);
const visible = computed(() => chat.collaborationEnabled || teams.value.length > 0 || hasDiscussions.value || !!error.value);
let unsubscribe: (() => void) | undefined;
let generation = 0;

async function load() {
  const request = ++generation;
  const sessionId = chat.sessionId;
  teams.value = [];
  error.value = "";
  hasDiscussions.value = false;
  try {
    const result = await window.vela?.discussions?.listTeams?.(sessionId);
    if (request === generation && sessionId === chat.sessionId) {
      const loaded = result ?? [];
      teams.value = [...loaded, ...teams.value.filter((team) => !loaded.some((item) => item.id === team.id))];
    }
  } catch (cause) {
    if (request === generation && sessionId === chat.sessionId)
      error.value = t("teamCollaboration.loadFailed", { error: cause instanceof Error ? cause.message : String(cause) });
  }
}

onMounted(() => {
  unsubscribe = window.vela?.discussions?.onTeamUpdated?.((team) => {
    if (team.sessionId !== chat.sessionId) return;
    teams.value = [...teams.value.filter((item) => item.id !== team.id), team];
  });
});
watch(() => chat.sessionId, load, { immediate: true });
onBeforeUnmount(() => { generation++; unsubscribe?.(); });
</script>

<template>
  <section v-show="visible" class="flex min-w-0 flex-col" data-testid="team-discussion-section">
    <SessionSectionHead :icon="IconUsersGroup" :title="t('teamCollaboration.title')" :open="open" :count="teams.length ? String(teams.length) : t('teamCollaboration.pending')" @toggle="open = !open" />
    <div v-show="open" class="mt-0 flex min-w-0 flex-col gap-1.5">
      <p v-if="error" class="m-0 px-1 text-[11px] text-[var(--color-err)]" role="alert">{{ error }}</p>
      <p v-if="chat.collaborationEnabled && !teams.length && !hasDiscussions" class="m-0 text-[11.5px] leading-[1.45] text-[var(--color-dim)]">{{ t('teamCollaboration.waiting') }}</p>
      <div v-for="team in teams" :key="team.id" class="flex min-w-0 flex-col gap-1 rounded-[6px] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-2 py-1.5" data-testid="session-team">
        <span class="truncate text-[12px] font-medium leading-[1.45] text-[var(--color-txt)]">{{ team.name }}</span>
        <div class="flex min-w-0 flex-wrap items-center gap-1">
          <Tag v-for="member in team.members" :key="member.id" size="compact" variant="secondary" :title="member.role">{{ member.name }}</Tag>
        </div>
      </div>
      <DiscussionSection :key="chat.sessionId" :session-id="chat.sessionId" embedded hide-empty @visibility="hasDiscussions = $event" />
    </div>
  </section>
</template>
