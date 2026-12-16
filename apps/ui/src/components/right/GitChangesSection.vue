<script setup lang="ts">
import { IconArrowBackUp as Undo2, IconChevronDown as ChevronDown, IconChevronRight as ChevronRight, IconMinus as Minus, IconPlus as Plus } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import DiffView from "@/components/right/DiffView.vue";
import { useGitStore } from "@/stores/git";
import type { GitFileChange } from "@vela/shared";

defineProps<{ open?: boolean; collapsible?: boolean }>();
const emit = defineEmits<{ toggle?: [] }>();

const { t } = useI18n();
const gp = (key: string) => t(`git-panel.gitPanel.${key}`);
const gitStore = useGitStore();

const staged = computed(() => gitStore.stagedFiles);
const unstaged = computed(() => gitStore.unstagedFiles);
const conflicts = computed(() => gitStore.conflictFiles);

const discardTarget = ref<string | null>(null);

// 文件行内 Diff 展开状态与缓存
const expandedFiles = ref<Set<string>>(new Set());
const fileDiffs = ref<Map<string, string>>(new Map());
const loadingDiffs = ref<Set<string>>(new Set());

const failedDiffs = ref(new Set<string>());
let generation = 0;
watch(() => gitStore.contextKey, () => {
  generation++;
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

function statusChar(c: GitFileChange): string {
  if (c.untracked) return "?";
  if (c.x !== " ") return c.x;
  return c.y !== " " ? c.y : "M";
}

async function toggleFileDiff(path: string, side?: "staged" | "unstaged") {
  const key = `${side === "staged" ? "s:" : "u:"}${path}`;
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
  <div class="changes-list">
    <p v-if="gitStore.repositoryError" role="alert" class="break-all text-xs text-[var(--color-err)]">{{ gitStore.repositoryError }}</p>
    <!-- 冲突文件 -->
    <div v-if="conflicts.length" class="change-group">
      <header class="change-group-head">
        <span>{{ gp('conflictsGroup') }} ({{ conflicts.length }})</span>
        <button
          type="button"
          class="group-action-link"
          :aria-label="gp('resolveAll')"
          @click="gitStore.resolveConflicts()"
        >
          {{ gp('resolveAll') }}
        </button>
      </header>
      <div v-for="f in conflicts" :key="f.path" class="file-item-wrap">
        <div class="file-row" @click="toggleFileDiff(f.path)">
          <div class="file-left">
            <ChevronRight
              class="size-3 text-[var(--color-dim)] transition-transform duration-100"
              :class="{ 'rotate-90': expandedFiles.has(`u:${f.path}`) }"
            />
            <span class="status-char status-D">U</span>
            <div class="file-path-wrap">
              <button type="button" class="file-name mono text-left" :title="f.path" :aria-expanded="expandedFiles.has(`u:${f.path}`)">{{ splitPath(f.path).name }}</button>
              <span v-if="splitPath(f.path).dir" class="file-dir mono">{{ splitPath(f.path).dir }}</span>
            </div>
          </div>
          <div class="file-right">
            <button
              type="button"
              class="stage-btn"
              :title="gp('resolveFile')"
              :aria-label="gp('resolveFile')"
              @click.stop="gitStore.stage([f.path])"
            >
              <Plus class="size-3" />
            </button>
          </div>
        </div>
        <div v-if="expandedFiles.has(`u:${f.path}`)" class="inline-diff-pane">
          <div v-if="loadingDiffs.has(`u:${f.path}`)" class="diff-hint">{{ t('panels.loadingDiff') }}</div>
          <div v-else-if="failedDiffs.has(`u:${f.path}`)" role="alert" class="diff-hint">{{ gp("historyDiffFailed") }}</div>
          <DiffView
            v-else-if="fileDiffs.get(`u:${f.path}`)"
            :diff="fileDiffs.get(`u:${f.path}`)!"
            :path="f.path"
          />
          <div v-else class="diff-hint">{{ t('panels.noDiffContent') }}</div>
        </div>
      </div>
    </div>

    <!-- 已暂存文件 -->
    <div v-if="staged.length" class="change-group">
      <header class="change-group-head">
        <span>{{ gp('stagedGroup') }} ({{ staged.length }})</span>
        <button
          type="button"
          class="group-action-link"
          :aria-label="gp('unstageAll')"
          @click="gitStore.unstageAll()"
        >
          {{ gp('unstageAll') }}
        </button>
      </header>
      <div v-for="f in staged" :key="f.path" class="file-item-wrap">
        <div class="file-row" @click="toggleFileDiff(f.path, 'staged')">
          <div class="file-left">
            <ChevronRight
              class="size-3 text-[var(--color-dim)] transition-transform duration-100"
              :class="{ 'rotate-90': expandedFiles.has(`s:${f.path}`) }"
            />
            <span class="status-char" :class="`status-${statusChar(f)}`">{{ statusChar(f) }}</span>
            <div class="file-path-wrap">
              <button type="button" class="file-name mono text-left" :title="f.path" :aria-expanded="expandedFiles.has(`s:${f.path}`)">{{ splitPath(f.path).name }}</button>
              <span v-if="splitPath(f.path).dir" class="file-dir mono">{{ splitPath(f.path).dir }}</span>
            </div>
          </div>
          <div class="file-right">
            <span class="diff-stat">
              <span v-if="f.add" class="diff-add">+{{ f.add }}</span>
              <span v-if="f.del" class="diff-del">-{{ f.del }}</span>
            </span>
            <button
              type="button"
              class="stage-btn"
              :title="gp('unstageFile')"
              :aria-label="gp('unstageFile')"
              @click.stop="gitStore.unstage([f.path])"
            >
              <Minus class="size-3" />
            </button>
          </div>
        </div>
        <div v-if="expandedFiles.has(`s:${f.path}`)" class="inline-diff-pane">
          <div v-if="loadingDiffs.has(`s:${f.path}`)" class="diff-hint">{{ t('panels.loadingDiff') }}</div>
          <div v-else-if="failedDiffs.has(`s:${f.path}`)" role="alert" class="diff-hint">{{ gp("historyDiffFailed") }}</div>
          <DiffView
            v-else-if="fileDiffs.get(`s:${f.path}`)"
            :diff="fileDiffs.get(`s:${f.path}`)!"
            :path="f.path"
            staged
          />
          <div v-else class="diff-hint">{{ t('panels.noDiffContent') }}</div>
        </div>
      </div>
    </div>

    <!-- 更改 (未暂存) 文件 -->
    <div v-if="unstaged.length" class="change-group">
      <header class="change-group-head">
        <span>{{ gp('changesGroup') }} ({{ unstaged.length }})</span>
        <button
          type="button"
          class="group-action-link"
          :aria-label="gp('stageAll')"
          @click="gitStore.stageAll()"
        >
          {{ gp('stageAll') }}
        </button>
      </header>
      <div v-for="f in unstaged" :key="f.path" class="file-item-wrap">
        <div class="file-row" @click="toggleFileDiff(f.path, 'unstaged')">
          <div class="file-left">
            <ChevronRight
              class="size-3 text-[var(--color-dim)] transition-transform duration-100"
              :class="{ 'rotate-90': expandedFiles.has(`u:${f.path}`) }"
            />
            <span class="status-char" :class="`status-${statusChar(f)}`">{{ statusChar(f) }}</span>
            <div class="file-path-wrap">
              <button type="button" class="file-name mono text-left" :title="f.path" :aria-expanded="expandedFiles.has(`u:${f.path}`)">{{ splitPath(f.path).name }}</button>
              <span v-if="splitPath(f.path).dir" class="file-dir mono">{{ splitPath(f.path).dir }}</span>
            </div>
          </div>
          <div class="file-right">
            <span class="diff-stat">
              <span v-if="f.add" class="diff-add">+{{ f.add }}</span>
              <span v-if="f.del" class="diff-del">-{{ f.del }}</span>
            </span>
            <button
              type="button"
              class="stage-btn"
              :title="t('panels.discard')"
              :aria-label="t('panels.discard')"
              @click.stop="discardTarget = f.path"
            >
              <Undo2 class="size-3" />
            </button>
            <button
              type="button"
              class="stage-btn"
              :title="gp('stageFile')"
              :aria-label="gp('stageFile')"
              @click.stop="gitStore.stage([f.path])"
            >
              <Plus class="size-3" />
            </button>
          </div>
        </div>
        <div v-if="expandedFiles.has(`u:${f.path}`)" class="inline-diff-pane">
          <div v-if="loadingDiffs.has(`u:${f.path}`)" class="diff-hint">{{ t('panels.loadingDiff') }}</div>
          <div v-else-if="failedDiffs.has(`u:${f.path}`)" role="alert" class="diff-hint">{{ gp("historyDiffFailed") }}</div>
          <DiffView
            v-else-if="fileDiffs.get(`u:${f.path}`)"
            :diff="fileDiffs.get(`u:${f.path}`)!"
            :path="f.path"
          />
          <div v-else class="diff-hint">{{ t('panels.noDiffContent') }}</div>
        </div>
      </div>
    </div>

    <p v-if="!gitStore.repositoryError && !conflicts.length && !staged.length && !unstaged.length" role="status" class="empty-hint">
      {{ gitStore.loading ? t('panels.loading') : t('panels.noChanges') }}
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
.changes-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px;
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
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 4px 4px;
  font-size: 11px;
  font-weight: 600;
  color: var(--color-dim);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.group-action-link {
  font-size: 11px;
  font-weight: 500;
  color: var(--color-mut);
  text-transform: none;
  letter-spacing: 0;
  background: none;
  border: none;
  cursor: pointer;
}
.group-action-link:hover {
  color: var(--color-txt);
}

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
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.status-char {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 700;
  font-family: var(--font-mono);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.status-M { background: color-mix(in srgb, var(--agent-approval) 14%, transparent); color: var(--agent-approval); }
.status-A { background: color-mix(in srgb, var(--color-ok) 14%, transparent); color: var(--color-ok); }
.status-D { background: color-mix(in srgb, var(--color-err) 14%, transparent); color: var(--color-err); }
.status-\? { background: var(--color-menu-active); color: var(--color-mut); }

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

.stage-btn {
  width: var(--control-h-xs);
  height: var(--control-h-xs);
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--color-mut);
  opacity: 0.7;
  background: none;
  border: none;
  cursor: pointer;
}
.file-row:hover .stage-btn {
  opacity: 1;
  background: var(--color-menu-active);
  color: var(--color-txt);
}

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
