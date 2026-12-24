<script setup lang="ts">
import { IconArrowBackUp as Undo2, IconSearch, IconX, IconChevronRight as ChevronRight, IconMinus as Minus, IconPlus as Plus } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import DiffView from "@/components/right/DiffView.vue";
import FileIcon from "@/components/files/FileIcon.vue";
import { useGitStore } from "@/stores/git";
import type { GitFileChange } from "@vela/shared";

defineProps<{ open?: boolean; collapsible?: boolean }>();
const emit = defineEmits<{ toggle?: [] }>();

const { t } = useI18n();
const gp = (key: string) => t(`git-panel.gitPanel.${key}`);
const gitStore = useGitStore();

const query = ref("");
const filter = computed(() => query.value.trim().toLowerCase().replaceAll("\\", "/"));
const list = ref<HTMLElement>();
const search = ref<InstanceType<typeof Input>>();
const batch = 40;
type Group = "conflicts" | "staged" | "unstaged";
const collapsed = ref(new Set<Group>());
const initialLimits = () => ({ conflicts: batch, staged: batch, unstaged: batch });
const limits = ref(initialLimits());

function resetList() {
  limits.value = initialLimits();
  collapsed.value.clear();
  if (list.value) list.value.scrollTop = 0;
}
watch(filter, resetList);
function clearFilter() {
  query.value = "";
  search.value?.focus();
}

function group(id: Group, files: GitFileChange[], title: string, single: string, all: string) {
  // 搜索和批量操作覆盖整个组，只有 DOM 按需展开。
  const matches = filter.value ? files.filter(file => file.path.toLowerCase().includes(filter.value)) : files;
  const rows = collapsed.value.has(id) ? [] : matches.slice(0, limits.value[id]).map(f => ({
    ...splitPath(f.path),
    path: f.path,
    key: id + ":" + f.path,
    add: f.add, del: f.del,
    status: id === "conflicts" ? "U" : f.untracked ? "?" : id === "staged" ? f.x : f.y,
  }));
  return { id, title, single, all, total: files.length, matches, rows };
}

const groups = computed(() => [
  group("conflicts", gitStore.conflictFiles, "conflictsGroup", "resolveFile", filter.value ? "" : "resolveAll"),
  group("staged", gitStore.stagedFiles, "stagedGroup", "unstageFile", filter.value ? "unstageMatches" : "unstageAll"),
  group("unstaged", gitStore.unstagedFiles, "changesGroup", "stageFile", filter.value ? "stageMatches" : "stageAll"),
].filter(item => item.matches.length));

function applyGroup({ id, matches }: ReturnType<typeof group>) {
  if (gitStore.mutationBusy) return;
  if (filter.value) {
    const paths = matches.map(file => file.path);
    if (id === "staged") return gitStore.unstage(paths);
    if (id === "unstaged") return gitStore.stage(paths);
    return;
  }
  if (id === "conflicts") return gitStore.resolveConflicts();
  return id === "staged" ? gitStore.unstageAll() : gitStore.stageAll();
}

const discardTarget = ref<string | null>(null);

// 文件行内 Diff 展开状态与缓存
const expandedFiles = ref<Set<string>>(new Set());
const fileDiffs = ref<Map<string, string>>(new Map());
const loadingDiffs = ref<Set<string>>(new Set());

const failedDiffs = ref(new Set<string>());
let generation = 0;
watch(() => gitStore.contextKey, () => {
  generation++;
  query.value = "";
  resetList();
  discardTarget.value = null;
  failedDiffs.value.clear();
  expandedFiles.value.clear();
  fileDiffs.value.clear();
  loadingDiffs.value.clear();
}, { flush: "sync" });

function splitPath(fullPath: string) {
  const parts = fullPath.split("/");
  const name = parts.pop() || fullPath;
  const dir = parts.join("/");
  return { name, dir };
}

/** 文件状态 → 文件名语义色：新增/未跟踪、修改、删除/冲突 */
function statusTone(status: string): "add" | "mod" | "del" | "neutral" {
  if (status === "A" || status === "?") return "add";
  if (status === "M" || status === "R" || status === "C") return "mod";
  if (status === "D" || status === "U") return "del";
  return "neutral";
}

async function toggleFileDiff(path: string, id: Group) {
  const key = id + ":" + path;
  const side = id === "conflicts" ? undefined : id;
  if (expandedFiles.value.delete(key)) {
    fileDiffs.value.delete(key);
    return;
  }
  expandedFiles.value.add(key);
  if (loadingDiffs.value.has(key)) return;
  const request = generation;
  failedDiffs.value.delete(key);
  loadingDiffs.value.add(key);
  try {
    const result = await gitStore.openFileTab(path, side);
    if (request !== generation || !expandedFiles.value.has(key)) return;
    if (result === undefined) failedDiffs.value.add(key);
    else fileDiffs.value.set(key, result);
  } finally {
    if (request === generation) loadingDiffs.value.delete(key);
  }
}

async function confirmDiscard() {
  if (!discardTarget.value) return;
  await gitStore.discard([discardTarget.value]);
  discardTarget.value = null;
}
</script>

<template>
  <div class="changes-toolbar">
    <IconSearch class="size-3.5 shrink-0 text-[var(--color-mut)]" />
    <Input ref="search" v-model="query" variant="ghost" class="min-w-0 flex-1 px-0 text-xs"
      :placeholder="gp('fileSearch')" :aria-label="gp('fileSearch')" @keydown.esc.stop="clearFilter" />
    <Button v-if="query" type="button" variant="toolbar" size="icon-xs" :aria-label="gp('clearFilter')" @click="clearFilter">
      <IconX class="size-3.5" />
    </Button>
    <slot />
  </div>

  <div ref="list" class="changes-list">
    <p v-if="gitStore.repositoryError" role="alert" class="break-all text-xs text-[var(--color-err)]">{{ gitStore.repositoryError }}</p>
    <div v-for="g in groups" :key="g.id" class="change-group">
      <header class="change-group-head">
        <Button type="button" size="xs" variant="toolbar" :aria-expanded="!collapsed.has(g.id)"
          @click="collapsed.delete(g.id) || collapsed.add(g.id)">
          <ChevronRight class="size-3" :class="{ 'rotate-90': !collapsed.has(g.id) }" />
          {{ gp(g.title) }}
          <span class="tabular">{{ g.matches.length }}<template v-if="filter">/{{ g.total }}</template></span>
        </Button>
        <Button v-if="g.all" type="button" variant="toolbar" size="xs" class="group-action-link"
          :disabled="gitStore.mutationBusy" :aria-label="gp(g.all)" @click="applyGroup(g)">
          {{ gp(g.all) }}
        </Button>
      </header>
      <div v-for="f in g.rows" :key="f.path" class="file-item-wrap">
        <div class="file-row">
          <Button variant="bare" type="button" class="file-left file-name" :title="f.path" :aria-label="f.path"
            :aria-expanded="expandedFiles.has(f.key)" @click="toggleFileDiff(f.path, g.id)">
            <ChevronRight class="size-3 shrink-0 text-[var(--color-dim)]" :class="{ 'rotate-90': expandedFiles.has(f.key) }" />
            <FileIcon :path="f.path" class="size-3.5 shrink-0" />
            <span class="file-path-wrap mono">
              <span class="truncate file-name-text" :class="`tone-${statusTone(f.status)}`" :data-status-tone="statusTone(f.status)">{{ f.name }}</span>
              <span v-if="f.dir" class="file-dir mono">{{ f.dir }}</span>
            </span>
          </Button>
          <div class="file-right">
            <span v-if="g.id !== 'conflicts'" class="diff-stat">
              <span v-if="f.add" class="diff-add">+{{ f.add }}</span>
              <span v-if="f.del" class="diff-del">-{{ f.del }}</span>
            </span>
            <Button v-if="g.id === 'unstaged'" type="button" variant="toolbar" size="icon-xs"
              :disabled="gitStore.mutationBusy" :title="t('panels.discard')" :aria-label="t('panels.discard')"
              @click="discardTarget = f.path">
              <Undo2 class="size-3.5" />
            </Button>
            <Button type="button" variant="toolbar" size="icon-xs" class="stage-btn"
              :disabled="gitStore.mutationBusy" :title="gp(g.single)" :aria-label="gp(g.single)"
              @click="g.id === 'staged' ? gitStore.unstage([f.path]) : gitStore.stage([f.path])">
              <Minus v-if="g.id === 'staged'" class="size-3.5" />
              <Plus v-else class="size-3.5" />
            </Button>
          </div>
        </div>
        <div v-if="expandedFiles.has(f.key)" class="inline-diff-pane">
          <div v-if="loadingDiffs.has(f.key)" class="diff-hint">{{ t('panels.loadingDiff') }}</div>
          <div v-else-if="failedDiffs.has(f.key)" role="alert" class="diff-hint">{{ gp('historyDiffFailed') }}</div>
          <DiffView v-else-if="fileDiffs.get(f.key)" :diff="fileDiffs.get(f.key)!" :path="f.path" :staged="g.id === 'staged'" />
          <div v-else class="diff-hint">{{ t('panels.noDiffContent') }}</div>
        </div>
      </div>
      <Button v-if="g.rows.length && g.rows.length < g.matches.length" type="button" size="xs" variant="toolbar"
        class="load-more" @click="limits[g.id] += batch">
        {{ gp('loadMore') }} · {{ g.rows.length }}/{{ g.matches.length }}
      </Button>
    </div>

    <p v-if="!gitStore.repositoryError && !groups.length" role="status" class="empty-hint">
      {{ gitStore.loading ? t('panels.loading') : filter ? gp('noMatchingFiles') : t('panels.noChanges') }}
    </p>

    <ConfirmDialog
      :open="!!discardTarget"
      :title="t('panels.discardFileTitle')"
      :description="t('panels.discardFileDesc', { path: discardTarget })"
      :confirm-label="t('panels.discardConfirm')"
      @update:open="(open) => { if (!open) discardTarget = null; }"
      @confirm="confirmDiscard"
    />
  </div>
</template>

<style scoped>
.changes-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-panel);
}
.changes-toolbar :deep(input[data-slot=input]:focus-visible) { outline: none; }
.changes-toolbar:focus-within { box-shadow: inset 0 -1px var(--ring); }
.changes-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scroll-padding-top: var(--control-h-sm);
  padding: 0 6px 6px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-family: var(--font-sans);
}

.change-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.change-group-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  min-height: var(--control-h-sm);
  padding-block: 3px;
  background: var(--color-side);
  border-bottom: 1px solid var(--color-line);
}
.group-action-link { color: var(--color-accent); }

.file-item-wrap {
  display: flex;
  flex-direction: column;
}

.file-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 7px;
  border-radius: var(--radius-sm);
  transition: background 0.1s ease;
  cursor: pointer;
}
.file-row:hover {
  background: var(--color-menu-hover);
}

.file-left {
  text-align: left;
  flex: 1;
  min-height: var(--control-h-xs);
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.file-name .file-label__icon {
  width: 14px;
  height: 14px;
  opacity: 0.9;
}
.file-name-text { min-width: 0; }
.tone-add { color: var(--color-ok); }
.tone-mod { color: var(--agent-approval); }
.tone-del { color: var(--color-err); }
.tone-neutral { color: var(--color-txt); }

.file-path-wrap {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.file-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--color-txt);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
}
.file-dir {
  font-size: 11px;
  color: var(--color-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.file-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.diff-stat {
  font-size: 11px;
  font-family: var(--font-mono);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.diff-add { color: var(--color-ok); }
.diff-del { color: var(--color-err); }

.inline-diff-pane {
  margin: 4px 0 8px 18px;
  padding: 6px;
  border-radius: var(--radius-sm);
  background: var(--color-input-bg);
  border: 1px solid var(--color-line);
  max-height: 380px;
  overflow: auto;
}

.diff-hint {
  font-size: 12px;
  color: var(--color-dim);
  padding: 8px;
  text-align: center;
}

.empty-hint {
  padding: 16px 8px;
  font-size: 12px;
  color: var(--color-dim);
  text-align: center;
}
@container inspector (max-width: 340px) {
  .change-group-head { flex-wrap: wrap; gap: 4px; }
  .file-row { padding-inline: 2px; gap: 4px; }
  .file-right { flex-wrap: wrap; justify-content: end; max-width: 42%; gap: 2px; }
  .diff-stat { flex-wrap: wrap; justify-content: end; }
}
</style>
