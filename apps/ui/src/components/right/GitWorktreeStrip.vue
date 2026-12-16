<script setup lang="ts">
import { IconChevronDown, IconPlus, IconTrash, IconX } from "@tabler/icons-vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import type { RepoWorktree } from "@vela/shared";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useGitStore } from "@/stores/git";

const git = useGitStore();
const { t } = useI18n();
const gp = (key: string) => t(`git-panel.gitPanel.${key}`);
const visible = computed(() => git.worktrees.filter((tree) => !git.isClosed(tree.path)));
const adding = ref(false);
const name = ref("");
const pending = ref(false);
const target = ref<RepoWorktree>();
const error = ref("");
const busy = computed(() => git.mutationBusy || git.treesLoading || pending.value);
const branch = (tree: RepoWorktree) => (tree.path === git.cwd() && git.branch ? git.branch : tree.branch || tree.head);

async function mutate(remove: boolean) {
  if (busy.value) return;
  error.value = "";
  pending.value = true;
  try {
    if (remove && target.value) {
      await git.removeTree(target.value.path);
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
    <div class="wt-label">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M8 2v12M8 6l4-2.5M8 9.5l-4-2.5"/>
      </svg>
      <span>{{ t('worktree.listTitle') }}</span>
      <span class="count-pill tabular">{{ git.treesLoading ? '…' : git.worktrees.length }}</span>
    </div>

    <div class="wt-cards">
      <div
        v-for="tree in visible"
        :key="tree.path"
        class="wt-card"
        :class="{ active: tree.path === git.cwd() }"
        :title="tree.blockedReason || tree.path"
      >
        <button
          type="button"
          class="wt-info"
          :disabled="busy || !tree.operable"
          @click="git.selectTree(tree.path)"
        >
          <div class="wt-branch-line">
            <span class="mono">{{ branch(tree) }}</span>
            <span v-if="tree.path === git.cwd()" class="wt-status-tag">当前</span>
            <span v-else-if="git.summaries[tree.path]?.dirty" class="badge-dirty tabular">+{{ git.summaries[tree.path]?.dirty }}</span>
          </div>
          <span class="wt-path-line mono">{{ tree.path }}</span>
        </button>

        <div class="wt-ops">
          <button
            v-if="tree.kind === 'linked'"
            type="button"
            class="wt-op-btn"
            :title="gp('closeTree')"
            :aria-label="gp('closeTree')"
            :disabled="busy"
            @click.stop="git.closeTree(tree.path)"
          >
            <IconX class="size-3" />
          </button>
          <button
            v-if="tree.kind === 'linked'"
            type="button"
            class="wt-op-btn danger"
            :title="tree.blockedReason || t('worktree.remove')"
            :aria-label="t('worktree.remove')"
            :disabled="busy || !git.canRemoveTree(tree)"
            @click.stop="target = tree"
          >
            <IconTrash class="size-3" />
          </button>
        </div>
      </div>
    </div>

    <Popover v-model:open="adding">
      <PopoverTrigger as-child>
        <button
          type="button"
          class="wt-add-btn"
          :disabled="busy || !git.cwd()"
          :title="t('worktree.create')"
          :aria-label="t('worktree.create')"
          @click="error = ''"
        >
          <IconPlus class="size-3" />
          <span>{{ t('worktree.create') }}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" class="w-64 p-3 border-[var(--border-hair)] bg-[var(--bg-elevated)]">
        <form class="flex flex-col gap-2" @submit.prevent="mutate(false)">
          <p class="m-0 text-xs text-muted-foreground">{{ t('git-panel.gitPanel.treeHint', { path: git.cwd() }) }}</p>
          <Input v-model="name" :disabled="pending" :placeholder="gp('treeName')" :aria-label="gp('treeName')" class="h-7 text-xs bg-[var(--bg-input)]" />
          <p v-if="error" role="alert" class="m-0 text-xs text-destructive">{{ error }}</p>
          <button type="submit" class="action-btn primary justify-center" :disabled="busy || !name.trim()">{{ t('worktree.create') }}</button>
        </form>
      </PopoverContent>
    </Popover>

    <ConfirmDialog
      :open="!!target"
      :title="t('worktree.remove')"
      :confirm-label="t('worktree.remove')"
      :pending="pending"
      :description="target ? t('worktree.removeTarget', { path: target.path, branch: target.branch }) : ''"
      @update:open="(open) => { if (!open && !pending) target = undefined; }"
      @confirm="mutate(true)"
    />
  </div>
</template>

<style scoped>
.worktree-strip {
  padding: 8px 14px;
  border-bottom: 1px solid var(--border-hair, #242934);
  background: rgba(22, 25, 31, 0.55);
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
  font-family: var(--font-sans);
}

.wt-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary, #9aa3b2);
  flex-shrink: 0;
}

.count-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--bg-hover, #212630);
  color: var(--text-secondary, #9aa3b2);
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
  background: rgba(154, 163, 178, 0.18);
  border-radius: 99px;
}

.wt-card {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--bg-elevated, #1b1f27);
  border: 1px solid var(--border-hair, #242934);
  flex-shrink: 0;
  transition: border-color 0.12s ease, background 0.12s ease;
}
.wt-card.active {
  border-color: rgba(88, 214, 141, 0.45);
  background: rgba(88, 214, 141, 0.06);
}

.wt-info {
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
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-primary, #eceff4);
}

.wt-status-tag {
  font-size: 10px;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--green-soft, rgba(88, 214, 141, 0.14));
  color: var(--green, #58d68d);
  font-weight: 600;
}

.badge-dirty {
  font-size: 10px;
  font-weight: 600;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--amber-soft, rgba(240, 180, 41, 0.14));
  color: var(--amber, #f0b429);
}

.wt-path-line {
  font-size: 10.5px;
  color: var(--text-muted, #687283);
  max-width: 140px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.wt-ops {
  display: flex;
  align-items: center;
  gap: 2px;
}

.wt-op-btn {
  height: 21px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10.5px;
  color: var(--text-secondary, #9aa3b2);
  display: inline-flex;
  align-items: center;
  gap: 2px;
  background: none;
  border: none;
}
.wt-op-btn:hover {
  background: var(--bg-hover, #212630);
  color: var(--text-primary, #eceff4);
}
.wt-op-btn.danger:hover {
  background: var(--red-soft, rgba(248, 113, 113, 0.14));
  color: var(--red, #f87171);
}

.wt-add-btn {
  height: 28px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px dashed var(--border-strong, #323947);
  color: var(--text-secondary, #9aa3b2);
  font-size: 11.5px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  background: none;
}
.wt-add-btn:hover {
  border-color: var(--accent, #5e6ad2);
  color: var(--accent-text, #a5b0ff);
  background: var(--accent-soft, rgba(94, 106, 210, 0.16));
}

.action-btn.primary {
  height: 26px;
  padding: 0 11px;
  border-radius: 5px;
  background: var(--accent, #5e6ad2);
  color: #fff;
  font-size: 12px;
  font-weight: 500;
  border: none;
}
</style>
