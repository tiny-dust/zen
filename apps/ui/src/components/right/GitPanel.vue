<script setup lang="ts">
import { IconChevronRight, IconGitFork } from "@tabler/icons-vue";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import GitBranchCard from "@/components/right/GitBranchCard.vue";
import GitChangesSection from "@/components/right/GitChangesSection.vue";
import GitCommitsSection from "@/components/right/GitCommitsSection.vue";
import GitQuickCommit from "@/components/right/GitQuickCommit.vue";
import GitWorktreeStrip from "@/components/right/GitWorktreeStrip.vue";
import GitRepositoryPicker from "@/components/git/GitRepositoryPicker.vue";
import { toast } from "@/components/ui/toast";
import { useGitStore } from "@/stores/git";

const gitStore = useGitStore();
const { t } = useI18n();

const gp = (key: string, params: Record<string, unknown> = {}) => t(`git-panel.gitPanel.${key}`, params);

// 图谱展开/折叠状态，默认展开
const graphCollapsed = ref(false);

onMounted(() => {
  gitStore.startStatusWatch();
  void gitStore.refreshLog();
  void gitStore.refreshBranches();
});
// 仓库列表首次到达或手动重扫时才刷新全量摘要，切仓仅补新仓工作树。
watch([() => gitStore.repositories, () => gitStore.repoKey], async ([repos, key], previous, onCleanup) => {
  if (!gitStore.cwd()) return;
  let active = true;
  onCleanup(() => { active = false; });
  await gitStore.refreshTrees();
  if (active && key === gitStore.repoKey && !gitStore.summariesLoading) {
    await gitStore.refreshSummaries(previous?.[0] === repos);
  }
}, { immediate: true });
onUnmounted(() => gitStore.stopStatusWatch());

type SyncOp = "Fetch" | "Pull" | "Push";
const syncBusy = ref<SyncOp | "">("");

// 窄栏以同一组面板切换，不卸载搜索结果、展开的 diff 和提交草稿。
type View = "repos" | "changes" | "graph";
const view = ref<View>("changes");
const currentView = computed(() => gitStore.cwd() ? view.value : "repos");
const changesPanel = ref<HTMLElement>();
const syncDisabled = computed(() => !!syncBusy.value || gitStore.mutationBusy || !gitStore.cwd());

async function runSync(op: SyncOp) {
  if (syncDisabled.value) return;
  syncBusy.value = op;
  try {
    // store 按实际结果（含冲突）提供反馈，不能把 Promise 完成当成同步成功。
    if (op === "Fetch") await gitStore.fetchRemote();
    else if (op === "Pull") await gitStore.pull();
    else await gitStore.push();
  } catch (cause) {
    toast.err(cause instanceof Error ? cause.message : String(cause));
  } finally {
    syncBusy.value = "";
  }
}

async function showChanges() {
  view.value = "changes";
  await nextTick();
  changesPanel.value?.focus();
}

const quickCommitRef = ref<InstanceType<typeof GitQuickCommit>>();

async function focusCommitInput() {
  view.value = "changes";
  await nextTick();
  quickCommitRef.value?.focus();
}

</script>

<template>
  <div class="git-card" :data-view="currentView" :class="{ 'no-repo': !gitStore.cwd() }">
    <div class="git-views" role="group" :aria-label="t('panels.gitRepositories')">
      <button type="button" :aria-pressed="currentView === 'repos'" @click="view = 'repos'">{{ gp('repos') }}</button>
      <button type="button" :aria-pressed="currentView === 'changes'" @click="view = 'changes'">{{ t('panels.changesSection') }}</button>
      <button type="button" :aria-pressed="currentView === 'graph'" @click="view = 'graph'">{{ t('panels.graphTab') }}</button>
    </div>
    <GitRepositoryPicker @refresh="gitStore.refreshRepositories()" @selected="showChanges" />

    <!-- RIGHT MAIN WORKSPACE -->
    <section class="main-workspace">
      <!-- 顶栏：仓库信息 + 同步与提交操作 -->
      <header class="repo-command-header">
        <GitBranchCard @show-changes="showChanges" />

        <div class="git-actions">
          <button
            type="button"
            class="action-btn"
            :disabled="syncDisabled"
            :aria-busy="syncBusy === 'Fetch'"
            @click="runSync('Fetch')"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M8 2.5v8M4.75 7.5 8 10.75 11.25 7.5M3 13.5h10"/>
            </svg>
            <span>{{ syncBusy === 'Fetch' ? 'Fetch…' : 'Fetch' }}</span>
          </button>

          <button
            type="button"
            class="action-btn"
            :disabled="syncDisabled"
            :aria-busy="syncBusy === 'Pull'"
            @click="runSync('Pull')"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M8 3v9M4.5 8.5 8 12l3.5-3.5"/>
            </svg>
            <span>{{ syncBusy === 'Pull' ? 'Pull…' : 'Pull' }}</span>
          </button>

          <button
            type="button"
            class="action-btn"
            :disabled="syncDisabled"
            :aria-busy="syncBusy === 'Push'"
            @click="runSync('Push')"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M8 13V4M4.5 7.5 8 4l3.5 3.5"/>
            </svg>
            <span>{{ syncBusy === 'Push' ? 'Push…' : 'Push' }}</span>
          </button>

          <button
            type="button"
            class="action-btn primary"
            :disabled="!gitStore.cwd()"
            @click="focusCommitInput"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="8" cy="8" r="2.75"/><path d="M2 8h3.25M10.75 8H14"/>
            </svg>
            <span>{{ gp('commit') }} <template v-if="gitStore.files.length">({{ gitStore.files.length }})</template></span>
          </button>
        </div>
      </header>

      <!-- Worktree Strip (Always Visible) -->
      <GitWorktreeStrip />

      <!-- Split Workspace: 对换顺序（左侧变更 + 提交，右侧图谱），且图谱支持展开/折叠 -->
      <div class="split-body" :class="{ 'graph-collapsed': graphCollapsed }">
        <!-- 变更面板（左侧为主，支持展开查看文件 Diff） -->
        <aside ref="changesPanel" class="changes-pane" tabindex="-1" :aria-label="t('panels.changesSection')">
          <div class="changes-header">
            <div class="changes-title-wrap">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="var(--color-mut)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M2.5 4.5A1.5 1.5 0 0 1 4 3h2.6l1.2 1.5H12A1.5 1.5 0 0 1 13.5 6v5.5A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5v-7Z"/>
              </svg>
              <span class="changes-title">{{ t('panels.changesSection') }}</span>
              <span class="count-pill tabular">{{ gitStore.files.length }}</span>
            </div>

            <!-- 折叠态时提供快速展开图谱按钮 -->
            <button
              v-if="graphCollapsed"
              type="button"
              class="graph-toggle-btn"
              :title="t('panels.expand') + ' ' + t('panels.graphTab')"
              :aria-label="t('panels.expand') + ' ' + t('panels.graphTab')"
              @click="graphCollapsed = false"
            >
              <IconGitFork class="size-3.5" />
              <span>{{ t('panels.graphTab') }}</span>
            </button>
          </div>

          <GitChangesSection :open="true" :collapsible="false" />

          <GitQuickCommit ref="quickCommitRef" />
        </aside>

        <!-- 图谱面板（右侧，支持折叠与搜索） -->
        <div class="graph-wrapper">
          <div class="graph-collapse-bar">
            <button
              type="button"
              class="collapse-trigger-btn"
              :title="t('panels.collapse') + ' ' + t('panels.graphTab')"
              :aria-label="t('panels.collapse') + ' ' + t('panels.graphTab')"
              @click="graphCollapsed = true"
            >
              <IconChevronRight class="size-3.5" />
            </button>
          </div>
          <GitCommitsSection class="flex-1 min-w-0" />
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.git-card {
  width: 100%;
  height: 100%;
  display: grid;
  grid-template-columns: clamp(220px, 24cqi, 264px) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  min-height: 0;
  border-radius: var(--radius-md);
  background: var(--color-panel);
  border: 1px solid var(--color-line);
  overflow: hidden;
  font-family: var(--font-sans);
  color: var(--color-txt);
  font-size: 13px;
  line-height: 1.45;
}

.main-workspace {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--color-panel);
}

.repo-command-header {
  flex-wrap: wrap;
  padding: 10px 14px;
  border-bottom: 1px solid var(--color-line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
  background: var(--color-side);
}

.git-actions {
  flex-wrap: wrap;
  max-width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.action-btn {
  height: var(--control-h-sm);
  padding: 0 10px;
  border-radius: var(--radius-sm);
  background: var(--color-raise);
  border: 1px solid var(--color-line);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
  color: var(--color-txt);
  transition: background 0.12s ease, border-color 0.12s ease;
  cursor: pointer;
}
.action-btn:hover:not(:disabled) {
  background: var(--color-menu-hover);
  border-color: var(--color-line-strong);
}
.action-btn.primary {
  background: var(--color-send);
  border-color: var(--color-send);
  color: var(--color-send-fg);
}
.action-btn.primary:hover:not(:disabled) {
  opacity: .86;
}
.action-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 顺序对换：左侧为变更（主区），右侧为图谱；支持图谱折叠 */
.split-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  grid-template-rows: minmax(0, 1fr);
}

.split-body.graph-collapsed {
  grid-template-columns: 1fr;
}

.changes-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--color-side);
  border-right: 1px solid var(--color-line);
}

.graph-wrapper {
  display: flex;
  min-width: 0;
  min-height: 0;
  position: relative;
}

.graph-collapse-bar {
  display: flex;
  align-items: center;
  padding: 4px 2px;
  background: var(--color-panel);
  border-right: 1px solid var(--color-line);
}

.collapse-trigger-btn {
  width: 18px;
  height: var(--control-h-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  color: var(--color-dim);
  background: none;
  border: none;
  cursor: pointer;
  transition: color 0.1s ease, background 0.1s ease;
}
.collapse-trigger-btn:hover {
  background: var(--color-menu-hover);
  color: var(--color-txt);
}

.graph-toggle-btn {
  height: 24px;
  padding: 0 7px;
  border-radius: 4px;
  background: var(--color-raise);
  border: 1px solid var(--color-line);
  font-size: 11px;
  color: var(--color-mut);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}
.graph-toggle-btn:hover {
  background: var(--color-menu-hover);
  color: var(--color-txt);
}

.changes-header {
  padding: 8px 12px;
  border-bottom: 1px solid var(--color-line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-shrink: 0;
  height: 43px;
}

.changes-title-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.changes-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-txt);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.count-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--color-menu-hover);
  color: var(--color-mut);
}

.git-views, .graph-collapsed .graph-wrapper, .no-repo .main-workspace { display: none; }
.no-repo { grid-template-columns: minmax(0, 1fr); }
.changes-pane:focus-visible { outline: 1px solid var(--ring); outline-offset: -1px; }

/* 以可拖动的面板宽度为准。仓库、变更和图谱在窄栏共用可用宽度。 */
@container inspector (max-width: 960px) {
  .git-card {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }
  .git-card.no-repo { grid-template-rows: minmax(0, 1fr); }
  .git-card:not(.no-repo) .git-views {
    display: flex;
    gap: 2px;
    padding: 4px;
    border-bottom: 1px solid var(--color-line);
  }
  .git-views button {
    flex: 1 0 auto;
    padding: 0 4px;
    min-height: var(--control-h-sm);
    font-size: 12px;
    border-radius: var(--radius-sm);
    color: var(--color-mut);
    cursor: pointer;
  }
  .git-views button:hover { background: var(--color-menu-hover); }
  .git-views button[aria-pressed=true] {
    color: var(--color-txt-strong);
    background: var(--color-menu-active);
    font-weight: 550;
  }
  .git-card:not([data-view="repos"]) .repo-rail,
  [data-view="repos"] .main-workspace,
  [data-view="changes"] .graph-wrapper,
  [data-view="graph"] .changes-pane,
  .graph-collapse-bar, .graph-toggle-btn { display: none; }
  [data-view="graph"] .graph-wrapper { display: flex; }
  .main-workspace { overflow-y: auto; }
  .split-body { grid-template-columns: minmax(0, 1fr); min-height: 270px; }
  .changes-pane { border-right: 0; }
  .repo-command-header { gap: 6px; padding: 8px; }
  .git-actions { gap: 4px; }
  .action-btn { padding: 0 7px; }
}
@container inspector (max-width: 370px) {
  .git-actions { width: 100%; }
  .action-btn { padding: 0 4px; justify-content: center; flex: 1 0 auto; }
  .action-btn svg { display: none; }
  .git-views button { font-size: 11px; }
}
</style>
