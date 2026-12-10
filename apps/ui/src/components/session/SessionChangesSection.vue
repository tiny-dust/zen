<script setup lang="ts">
import { IconArrowUp as ArrowUp, IconGitBranch as GitBranch, IconGitCommit as GitCommit, IconGitFork as GitFork, IconRefresh as Refresh } from "@tabler/icons-vue";
import { computed, ref, toRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { SessionRepositoryChange } from "@zen/shared";
import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { useSessionChanges } from "@/composables/useSessionChanges";
import { useChatStore } from "@/stores/chat";

const { t } = useI18n();
const chat = useChatStore();
const changes = useSessionChanges(toRef(chat, "sessionWorkspaceId"), () => chat.sessionId ?? "");
const { rows, error, feedback, loading, busy } = changes;
const open = ref(true);
const target = ref<SessionRepositoryChange | null>(null);
const action = ref<"checkout" | "commit" | "push" | "handoff" | "">("");
const branches = ref<string[]>([]);
const branchLoading = ref(false);
const branchError = ref("");
const filter = ref("");
let branchRevision = 0;
const dialogOpen = computed({ get: () => !!action.value, set: (value: boolean) => { if (!value && !busy.value) { action.value = ""; branchRevision++; } } });
const filteredBranches = computed(() => branches.value.filter(name => name.toLowerCase().includes(filter.value.trim().toLowerCase())));
const dialogTitle = computed(() => t(`sessionEnvironment.${action.value === "checkout" ? "chooseBranch" : action.value === "commit" ? "confirmCommit" : action.value === "push" ? "confirmPush" : "confirmHandoff"}`));
const dialogDescription = computed(() => action.value === "checkout" ? (target.value?.executionPath ?? "") : t(`sessionEnvironment.${action.value === "commit" ? "commitHint" : action.value === "push" ? "pushHint" : "handoffHint"}`, { count: target.value?.files.length ?? 0 }));
watch(() => `${chat.sessionWorkspaceId}:${chat.sessionId}`, () => { action.value = ""; target.value = null; branchRevision++; });

async function choose(row: SessionRepositoryChange, next: typeof action.value) {
  target.value = { ...row, files: [...row.files] };
  action.value = next; filter.value = ""; branchError.value = ""; branches.value = [];
  const revision = ++branchRevision;
  if (next !== "checkout") return;
  branchLoading.value = true;
  try {
    if (!window.zen?.git?.branches) throw new Error(t("sessionEnvironment.unavailable"));
    const result = await window.zen.git.branches(row.executionPath);
    if (revision !== branchRevision) return;
    branches.value = [...new Set([...result.local, ...result.remote].filter(item => item.name !== "HEAD" && item.name !== row.branch).map(item => item.name))];
  } catch (cause) {
    if (revision === branchRevision) branchError.value = cause instanceof Error ? cause.message : String(cause);
  } finally { if (revision === branchRevision) branchLoading.value = false; }
}
async function execute(branch?: string) {
  const row = target.value;
  const next = action.value;
  if (!row || !next || busy.value) return;
  const revision = branchRevision;
  const session = chat.sessionId;
  const selection = chat.effectiveSelection;
  const ok = await changes.act(row, next, branch, selection.providerId && selection.modelId ? { providerId: selection.providerId, modelId: selection.modelId } : undefined);
  if (revision !== branchRevision || session !== chat.sessionId) return;
  action.value = "";
  if (ok) target.value = null;
}
</script>

<template>
  <section class="flex min-w-0 flex-col" data-testid="session-changes" data-environment-section="changes">
    <div class="flex items-center">
      <SessionSectionHead class="min-w-0 flex-1" :icon="GitBranch" :title="t('sessionEnvironment.changes')" :open="open" @toggle="open = !open" />
      <Button variant="ghost" size="icon-xs" :aria-label="t('sessionEnvironment.refresh')" :disabled="loading || busy" @click="changes.refresh()"><Refresh class="size-3 text-[var(--color-dim)]" :class="loading ? 'animate-spin' : ''" /></Button>
    </div>
    <div v-if="open" class="mt-0.5 flex min-w-0 flex-col gap-1">
      <p v-if="loading && !rows.length" class="m-0 px-1 text-[12px] leading-5 text-[var(--color-dim)]">{{ t('sessionEnvironment.loading') }}</p>
      <p v-else-if="!rows.length && !error" class="m-0 px-1 text-[12px] leading-5 text-[var(--color-dim)]">{{ t('sessionEnvironment.empty') }}</p>
      <DropdownMenu v-for="row in rows" :key="`${row.repositoryId}:${row.executionPath}`">
        <DropdownMenuTrigger as-child>
          <Button variant="ghost" class="h-7 w-full min-w-0 justify-start gap-2 rounded-[var(--radius-sm)] bg-[var(--color-np-btn-bg)] px-2 text-left text-[12px] font-normal leading-4 hover:bg-[var(--color-menu-hover)]" :disabled="busy" :title="row.executionPath + (row.binaryFiles ? ` · ${t('sessionEnvironment.binary', { count: row.binaryFiles })}` : '')" :data-repository="row.repositoryPath">
            <GitBranch class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-[var(--color-txt)]">{{ row.name }}<span class="text-[var(--color-mut)]"> · {{ row.branch || 'HEAD' }}</span></span>
            <span class="flex-none tabular-nums text-[var(--color-add)]">+{{ row.additions }}</span>
            <span class="flex-none tabular-nums text-[var(--color-del)]">-{{ row.deletions }}</span>
            <span v-if="row.binaryFiles" class="sr-only">{{ t('sessionEnvironment.binary', { count: row.binaryFiles }) }}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="left" :collision-padding="8" class="min-w-44">
          <DropdownMenuItem :disabled="busy || !!row.error || !row.files.length" @select="choose(row, 'commit')"><GitCommit />{{ t('sessionEnvironment.commit') }}</DropdownMenuItem>
          <DropdownMenuItem :disabled="busy || !!row.error" @select="choose(row, 'push')"><ArrowUp />{{ t('sessionEnvironment.push') }}</DropdownMenuItem>
          <DropdownMenuItem :disabled="busy || !!row.error" @select="choose(row, 'checkout')"><GitBranch />{{ t('sessionEnvironment.checkout') }}</DropdownMenuItem>
          <DropdownMenuItem :disabled="busy || !!row.error" @select="choose(row, 'handoff')"><GitFork />{{ t('sessionEnvironment.handoff') }}</DropdownMenuItem>
        </DropdownMenuContent>
        <p v-if="row.error" class="m-0 px-1 text-[11px] leading-4 text-[var(--color-err)]" role="alert">{{ row.error }}</p>
      </DropdownMenu>
      <p v-if="error" class="m-0 px-1 text-[11px] leading-4 text-[var(--color-err)]" role="alert">{{ error }}</p>
      <p v-if="feedback" class="m-0 px-1 text-[11px] leading-4 text-[var(--color-mut)]" role="status">{{ feedback }}</p>
    </div>
    <Dialog v-model:open="dialogOpen">
      <DialogContent class="max-w-sm gap-3 border-[var(--color-line)] bg-[var(--color-popover)] p-4" :show-close-button="!busy">
        <DialogTitle class="text-[14px] text-[var(--color-txt-strong)]">{{ dialogTitle }}</DialogTitle>
        <DialogDescription class="break-words text-[12px] leading-5 text-[var(--color-mut)]">{{ dialogDescription }}</DialogDescription>
        <p v-if="target" class="m-0 truncate text-[12px] text-[var(--color-txt)]">{{ target.name }} · {{ target.branch }}</p>
        <template v-if="action === 'checkout'">
          <Input v-model="filter" :aria-label="t('sessionEnvironment.branch')" :placeholder="t('sessionEnvironment.chooseBranch')" />
          <p v-if="branchLoading" class="m-0 text-[12px] text-[var(--color-dim)]">{{ t('sessionEnvironment.loading') }}</p>
          <p v-if="branchError" class="m-0 text-[12px] text-[var(--color-err)]" role="alert">{{ branchError }}</p>
          <div class="flex max-h-56 flex-col overflow-y-auto">
            <Button v-for="branch in filteredBranches" :key="branch" variant="ghost" class="h-8 justify-start gap-2 text-[12px] font-normal" :disabled="busy" @click="execute(branch)"><GitBranch class="size-3.5" /><span class="truncate">{{ branch }}</span></Button>
            <p v-if="!branchLoading && !branchError && !filteredBranches.length" class="m-0 text-[12px] text-[var(--color-dim)]">{{ t('sessionEnvironment.noBranches') }}</p>
          </div>
        </template>
        <div v-else class="flex justify-end gap-2">
          <Button variant="ghost" size="sm" :disabled="busy" @click="dialogOpen = false">{{ t('sessionEnvironment.cancel') }}</Button>
          <Button size="sm" :disabled="busy" @click="execute()">{{ busy && action === 'commit' ? t('sessionEnvironment.generating') : t('sessionEnvironment.confirm') }}</Button>
        </div>
      </DialogContent>
    </Dialog>
  </section>
</template>
