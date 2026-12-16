<script setup lang="ts">
import { IconGitBranch as GitBranch, IconRefresh as Refresh } from "@tabler/icons-vue";
import { computed, ref, toRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { SessionRepositoryChange } from "@vela/shared";
import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import SessionRepositoryRow from "@/components/session/SessionRepositoryRow.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useSessionChanges } from "@/composables/useSessionChanges";
import { useChatStore } from "@/stores/chat";
import { useGitStore } from "@/stores/git";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";
import { useWorkspaceStore } from "@/stores/workspace";

const { t } = useI18n();
const chat = useChatStore();
const workspaces = useWorkspaceStore();
const workspace = computed(() => workspaces.groups.find(group => group.id === chat.sessionWorkspaceId));
const root = computed(() => workspace.value?.path);
const savedSession = computed(() => root.value && workspace.value?.sessions.some(item => item.id === chat.sessionId) ? chat.sessionId : "");
const changes = useSessionChanges(toRef(chat, "sessionWorkspaceId"), savedSession, root);
const { rows, error, notice, feedback, loading, busy } = changes;
const open = ref(true);
const section = ref<HTMLElement | null>(null);
let returnRepositoryPath = "";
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
const dialogDescription = computed(() => action.value === "checkout" ? (target.value?.executionPath ?? "") : t(`sessionEnvironment.${action.value === "commit" ? "commitHint" : action.value === "push" ? "pushHint" : "handoffHint"}` , { count: target.value?.files.length ?? 0 }));
watch([() => chat.sessionWorkspaceId, savedSession, root, notice], () => { action.value = ""; target.value = null; returnRepositoryPath = ""; branchRevision++; });

function restoreActionFocus(event: Event) {
  event.preventDefault();
  if (!returnRepositoryPath) return;
  const row = Array.from(section.value?.querySelectorAll<HTMLButtonElement>("button[data-repository]") ?? [])
    .find(button => button.dataset.repository === returnRepositoryPath);
  (row ?? section.value?.querySelector<HTMLButtonElement>("button"))?.focus({ preventScroll: true });
  returnRepositoryPath = "";
}

function openRepository(row: SessionRepositoryChange) {
  const git = useGitStore();
  if (git.mutationBusy) {
    feedback.value = t("sessionEnvironment.gitBusy");
    return;
  }
  feedback.value = "";
  useRightPanelStore().ensureTab("git");
  useLayoutStore().infoOpen = false;
  void git.selectRepository(row.executionPath);
}

async function choose(row: SessionRepositoryChange, next: typeof action.value) {
  returnRepositoryPath = row.repositoryPath;
  if (next === "commit") {
    const selection = chat.effectiveSelection;
    await changes.act(
      { ...row, files: [...row.files] },
      "commit",
      undefined,
      selection.providerId && selection.modelId ? { providerId: selection.providerId, modelId: selection.modelId } : undefined,
    );
    return;
  }
  target.value = { ...row, files: [...row.files] };
  action.value = next; filter.value = ""; branchError.value = ""; branches.value = [];
  const revision = ++branchRevision;
  if (next !== "checkout") return;
  branchLoading.value = true;
  try {
    if (!window.vela?.git?.branches) throw new Error(t("sessionEnvironment.unavailable"));
    const result = await window.vela.git.branches(row.executionPath);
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
  <div ref="section" class="flex min-w-0 flex-col gap-2" data-testid="session-changes">
    <SessionSectionHead :icon="GitBranch" :title="t('sessionEnvironment.changes')" :open="open" @toggle="open = !open">
      <template #actions>
        <button
          type="button"
          class="icon-btn"
          :title="t('sessionEnvironment.refresh')"
          :aria-label="t('sessionEnvironment.refresh')"
          :disabled="!savedSession || loading || busy"
          @click.stop="changes.refresh()"
        >
          <Refresh class="size-[13px]" :class="loading ? 'animate-spin' : ''" />
        </button>
      </template>
    </SessionSectionHead>

    <div v-if="open" class="flex min-w-0 flex-col gap-1.5">
      <p v-if="loading && !rows.length" class="m-0 text-[11.5px] leading-[1.45] text-[var(--color-dim)]">{{ t('sessionEnvironment.loading') }}</p>
      <p v-else-if="notice" class="m-0 text-[11.5px] leading-[1.45] text-[var(--color-dim)]" role="status">{{ notice }}</p>
      <p v-else-if="!rows.length && !error" class="m-0 text-[11.5px] leading-[1.45] text-[var(--color-dim)]">{{ t('sessionEnvironment.empty') }}</p>
      <template v-for="row in rows" :key="`${chat.sessionId}:${row.repositoryId}:${row.executionPath}`">
        <SessionRepositoryRow :row="row" :disabled="busy" @open="openRepository(row)" @action="choose(row, $event)" />
        <p v-if="row.error" class="m-0 px-1 text-[11px] leading-4 text-[var(--color-err)]" role="alert">{{ row.error }}</p>
      </template>
      <p v-if="error" class="m-0 px-1 text-[11px] leading-4 text-[var(--color-err)]" role="alert">{{ error }}</p>
      <p v-if="feedback" class="m-0 px-1 text-[11px] leading-4 text-[var(--color-mut)]" role="status">{{ feedback }}</p>
    </div>

    <Dialog v-model:open="dialogOpen">
      <DialogContent class="max-w-sm gap-3 border-[var(--color-line)] bg-[var(--color-popover)] p-4" :show-close-button="!busy" @close-auto-focus="restoreActionFocus">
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
  </div>
</template>

<style scoped>
.icon-btn {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary, #96a0af);
  transition: background 0.12s ease, color 0.12s ease;
}
.icon-btn:hover {
  background: var(--bg-hover, rgba(255, 255, 255, 0.045));
  color: var(--text-primary, #e6eaf0);
}
</style>
