<script setup lang="ts">
import { IconChevronDown, IconPlus, IconTrash, IconX } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { RepoWorktree } from "@vela/shared";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useGitStore } from "@/stores/git";

const git = useGitStore();
const { t } = useI18n();
const gp = (key: string) => t(`git-panel.gitPanel.${key}`);
const visible = computed(() => git.worktrees.filter((tree) => !git.isClosed(tree.path)));
const active = computed(() => git.worktrees.find(tree => tree.path === git.cwd()));
const filter = ref("");
const matching = computed(() => {
  const search = filter.value.trim().toLowerCase().replaceAll("\\", "/");
  return search ? git.worktrees.filter(tree =>
    branch(tree).toLowerCase().includes(search) || tree.path.toLowerCase().replaceAll("\\", "/").includes(search),
  ) : git.worktrees;
});
const reopening = ref(false);
watch(reopening, () => { filter.value = ""; });
const adding = ref(false);
const name = ref("");
const pending = ref(false);
const target = ref<RepoWorktree>();
const error = ref("");
const busy = computed(() => git.mutationBusy || git.treesLoading || pending.value);
const branch = (tree: RepoWorktree) => (tree.path === git.cwd() && git.branch ? git.branch : tree.branch || tree.head);

// 两个 detached 指向相同提交时，末级目录仍可区分；完整路径保留在提示和确认框。
function shortPath(path: string) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? "…/" + parts.slice(-2).join("/") : path;
}

function removeLabel(tree: RepoWorktree) {
  return t(tree.missing && tree.prunable ? "worktree.prune" : "worktree.remove");
}

function requestRemove(tree: RepoWorktree) {
  if (busy.value || !git.canRemoveTree(tree)) return;
  error.value = "";
  reopening.value = false;
  target.value = tree;
}

watch(() => git.repoKey, () => {
  target.value = undefined;
  adding.value = reopening.value = false;
  name.value = error.value = "";
});

async function mutate(remove: boolean) {
  if (busy.value) return;
  error.value = "";
  pending.value = true;
  try {
    if (remove && target.value) {
      await git.removeTree(target.value.path, target.value.missing);
    } else if (!remove && name.value.trim()) {
      await git.createTree(name.value.trim());
      name.value = "";
      adding.value = false;
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    target.value = undefined;
    pending.value = false;
  }
}
</script>

<template>
  <div class="worktree-strip" :aria-label="t('worktree.listTitle')">
    <Popover v-model:open="reopening">
      <PopoverTrigger as-child>
        <Button variant="toolbar" size="sm" class="tree-picker" type="button"
          :title="git.cwd() || gp('treeMenu')" :aria-label="gp('treeMenu')" :disabled="!git.worktrees.length">
          <span>{{ t('worktree.listTitle') }}</span>
          <span class="count-pill tabular">{{ git.treesLoading ? '…' : git.worktrees.length }}</span>
          <span v-if="active" class="tree-current mono truncate">{{ branch(active) }}</span>
          <IconChevronDown class="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" class="w-72 max-w-[90vw] p-1">
        <Input v-model="filter" :placeholder="gp('treeSearch')" :aria-label="gp('treeSearch')" class="h-7 text-xs" />
        <div class="mt-1 max-h-60 overflow-y-auto">
          <p v-if="!matching.length" role="status" class="p-2 text-xs text-muted-foreground">{{ gp('treeEmpty') }}</p>
          <div v-for="tree in matching" :key="tree.path" class="flex items-center gap-1">
            <Button variant="bare" type="button"
              class="tree-choice flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-[var(--radius-sm)] p-2 hover:bg-[var(--color-menu-hover)] disabled:opacity-50"
              :disabled="busy || !tree.operable" :title="tree.path" :aria-pressed="tree.path === git.cwd()"
              @click="git.selectTree(tree.path); reopening = false">
              <span class="wt-branch-line">
                <span class="truncate">{{ branch(tree) }}</span>
                <span v-if="tree.path === git.cwd()" class="wt-status-tag">{{ gp('currentBranch') }}</span>
                <span v-else-if="git.isClosed(tree.path)" class="count-pill">{{ gp('treeClosed') }}</span>
                <span v-else-if="git.summaries[tree.path]?.dirty" class="badge-dirty tabular">+{{ git.summaries[tree.path]?.dirty }}</span>
              </span>
              <span class="max-w-full truncate text-xs text-[var(--color-mut)]">{{ shortPath(tree.path) }}</span>
            </Button>
            <template v-if="tree.kind === 'linked'">
              <Button v-if="!git.isClosed(tree.path)" type="button" variant="toolbar" size="icon-xs"
                :title="gp('closeTree')" :aria-label="gp('closeTree')" :disabled="busy" @click="git.closeTree(tree.path)">
                <IconX class="size-3.5" />
              </Button>
              <Button type="button" variant="toolbar" size="icon-xs" class="wt-op-btn danger"
                :title="git.treeRemovalBlock(tree) || removeLabel(tree)"
                :aria-label="removeLabel(tree)" :disabled="busy || !git.canRemoveTree(tree)"
                @click="requestRemove(tree)">
                <IconTrash class="size-3.5" />
              </Button>
            </template>
          </div>
        </div>
      </PopoverContent>
    </Popover>

    <div class="wt-cards">
      <div
        v-for="tree in visible"
        :key="tree.path"
        class="wt-card"
        :class="{ active: tree.path === git.cwd() }"
        :title="tree.path"
      >
        <Button variant="bare"
          type="button"
          class="wt-info"
          :aria-pressed="tree.path === git.cwd()"
          :disabled="busy || !tree.operable"
          @click="git.selectTree(tree.path)"
        >
          <div class="wt-branch-line">
            <span class="mono truncate">{{ branch(tree) }}</span>
            <span v-if="tree.path === git.cwd()" class="wt-status-tag">{{ gp("currentBranch") }}</span>
            <span v-else-if="git.summaries[tree.path]?.dirty" class="badge-dirty tabular">+{{ git.summaries[tree.path]?.dirty }}</span>
          </div>
          <span class="wt-path-line mono">{{ shortPath(tree.path) }}</span>
        </Button>

        <div v-if="tree.kind === 'linked'" class="wt-ops">
          <Button variant="bare"
            type="button"
            class="wt-op-btn"
            :title="gp('closeTree')"
            :aria-label="gp('closeTree')"
            :disabled="busy"
            @click.stop="git.closeTree(tree.path)"
          >
            <IconX class="size-3" />
          </Button>
          <Button variant="bare"
            type="button"
            class="wt-op-btn danger"
            :title="git.treeRemovalBlock(tree) || removeLabel(tree)"
            :aria-label="removeLabel(tree)"
            :disabled="busy || !git.canRemoveTree(tree)"
            @click.stop="requestRemove(tree)"
          >
            <IconTrash class="size-3" />
          </Button>
        </div>
      </div>
    </div>

    <Popover v-model:open="adding">
      <PopoverTrigger as-child>
        <Button variant="bare"
          type="button"
          class="wt-add-btn"
          :disabled="busy || !git.cwd()"
          :title="t('worktree.create')"
          :aria-label="t('worktree.create')"
          @click="error = ''"
        >
          <IconPlus class="size-3" />
          <span>{{ t('worktree.create') }}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" class="w-64 p-3 break-all">
        <form class="flex flex-col gap-2" @submit.prevent="mutate(false)">
          <p class="m-0 text-xs text-muted-foreground">{{ t('git-panel.gitPanel.treeHint', { path: git.cwd() }) }}</p>
          <Input v-model="name" :disabled="pending" :placeholder="gp('treeName')" :aria-label="gp('treeName')" class="h-7 text-xs bg-[var(--color-input-bg)]" />
          <p v-if="error" role="alert" class="m-0 text-xs text-destructive">{{ error }}</p>
          <Button variant="bare" type="submit" class="action-btn primary justify-center" :disabled="busy || !name.trim()">{{ t('worktree.create') }}</Button>
        </form>
      </PopoverContent>
    </Popover>

    <p v-if="git.treesError || (!adding && error)" role="alert" class="m-0 basis-full break-all text-xs text-[var(--color-err)]">
      {{ git.treesError || error }}
      <Button variant="bare" v-if="git.treesError" type="button" class="underline" :disabled="busy" @click="git.refreshTrees()">{{ t('panels.retry') }}</Button>
    </p>
    <ConfirmDialog
      :open="!!target"
      :title="target ? removeLabel(target) : t('worktree.remove')"
      :confirm-label="target && removeLabel(target)"
      :pending="pending"
      :description="target ? t(target.missing ? 'worktree.pruneTarget' : 'worktree.removeTarget', { path: target.path, branch: target.branch }) : ''"
      @update:open="(open) => { if (!open && !pending) target = undefined; }"
      @confirm="mutate(true)"
    />
  </div>
</template>

<style scoped>
.worktree-strip {
  flex-wrap: wrap;
  padding: 8px 14px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-panel);
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
  font-family: var(--font-sans);
}

.tree-picker { min-width: 0; padding-inline: 4px; }
.tree-current { display: none; }
.tree-choice[aria-pressed="true"] { background: var(--color-menu-active); }

.count-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--color-menu-hover);
  color: var(--color-mut);
}

.wt-cards {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  overflow-x: auto;
  padding-bottom: 1px;
}
.wt-cards::-webkit-scrollbar { height: 4px; }
.wt-cards::-webkit-scrollbar-thumb {
  background: var(--color-line-strong);
  border-radius: 99px;
}

.wt-card {
  width: max-content;
  max-width: min(100%, 260px);
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  background: var(--color-raise);
  border: 1px solid var(--color-line);
  flex-shrink: 0;
  transition: border-color 0.12s ease, background 0.12s ease;
}
@media (prefers-reduced-motion: reduce) {
  .wt-card { transition: none; }
}
.wt-card.active {
  border-color: color-mix(in srgb, var(--color-ok) 45%, transparent);
  background: color-mix(in srgb, var(--color-ok) 7%, transparent);
}

.wt-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  text-align: left;
  cursor: pointer;
  background: none;
  border: none;
  padding: 0;
}

.wt-branch-line {
  max-width: 100%;
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
  color: var(--color-txt);
}

.wt-status-tag {
  flex: none;
  font-size: 10px;
  padding: 0 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--color-ok) 14%, transparent);
  color: var(--color-ok);
  font-weight: 600;
}

.badge-dirty {
  font-size: 10px;
  font-weight: 600;
  padding: 0 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--agent-approval) 14%, transparent);
  color: var(--agent-approval);
}

.wt-path-line {
  font-size: 11px;
  color: var(--color-dim);
  max-width: 148px;
  align-self: stretch;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.wt-ops {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
}

.wt-op-btn {
  height: var(--control-h-xs);
  padding: 0 5px;
  border-radius: 4px;
  font-size: 11px;
  color: var(--color-mut);
  display: inline-flex;
  align-items: center;
  gap: 2px;
  background: none;
  border: none;
}
.wt-op-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.wt-op-btn:not(:disabled):hover {
  background: var(--color-menu-hover);
  color: var(--color-txt);
}
.wt-op-btn.danger:not(:disabled):hover {
  background: color-mix(in srgb, var(--color-err) 14%, transparent);
  color: var(--color-err);
}

.wt-add-btn {
  height: var(--control-h-sm);
  padding: 0 9px;
  border-radius: var(--radius-sm);
  border: 1px dashed var(--color-line-strong);
  color: var(--color-mut);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  background: none;
}
.wt-add-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
}

.action-btn.primary {
  height: var(--control-h-sm);
  padding: 0 11px;
  border-radius: var(--radius-sm);
  background: var(--color-send);
  color: var(--color-send-fg);
  font-size: 12px;
  font-weight: 500;
  border: none;
}
@container inspector (max-width: 620px) {
  .worktree-strip { gap: 4px; padding: 6px 8px; }
  .wt-add-btn { margin-left: auto; padding-inline: 6px; }
  .wt-cards { display: none; }
  .tree-picker { flex: 1 1 0; justify-content: flex-start; }
  .tree-current { display: inline; color: var(--color-txt); }
}
</style>
