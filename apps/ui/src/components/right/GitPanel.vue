<script setup lang="ts">
import { IconChevronLeft, IconChevronRight, IconGitFork, IconLayoutSidebarRightCollapse, IconLayoutSidebarRightExpand } from "@tabler/icons-vue";
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import GitBranchCard from "@/components/right/GitBranchCard.vue";
import GitChangesSection from "@/components/right/GitChangesSection.vue";
import GitCommitsSection from "@/components/right/GitCommitsSection.vue";
import GitQuickCommit from "@/components/right/GitQuickCommit.vue";
import GitWorktreeStrip from "@/components/right/GitWorktreeStrip.vue";
import GitRepositoryPicker from "@/components/git/GitRepositoryPicker.vue";
import { useGitStore } from "@/stores/git";

/**
 * 右侧 Git 工作台 (1:1 复刻 vela_git.html 风格并增强交互)：
 * 左侧：repo-rail 264px 独立侧栏 (仓库列表、搜索、过滤 pills、底部统计)
 * 顶部：repo-command-header (当前仓库名、分支切换器 popover、上游状态与领先落后、Fetch/Pull/Push/提交按钮)
 * 次顶：worktree-strip (工作树条，切换、关闭、新建、移除)
 * 正文：split-body 
 *   - 顺序对换：左侧为主变更区 (changes-pane，包含变更文件列表、行内 Diff、快捷提交)
 *   - 右侧为图谱区 (graph-pane，支持展开与折叠)
 */

const gitStore = useGitStore();
const { t } = useI18n();

const gp = (key: string, params: Record<string, unknown> = {}) => t(`git-panel.gitPanel.${key}`, params);

// 图谱展开/折叠状态，默认展开
const graphCollapsed = ref(false);

onMounted(() => {
  gitStore.startStatusWatch();
  void gitStore.refreshLog();
  void gitStore.refreshBranches();
  void gitStore.refreshTrees();
});
onUnmounted(() => gitStore.stopStatusWatch());

type SyncOp = "Fetch" | "Pull" | "Push";
const syncBusy = ref<SyncOp | "">("");

const feedbackText = ref("");
let feedbackTimer: ReturnType<typeof setTimeout> | undefined;

function triggerFeedback(text: string) {
  feedbackText.value = text;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    feedbackText.value = "";
  }, 2400);
}

async function runSync(op: SyncOp) {
  if (syncBusy.value || !gitStore.cwd()) return;
  syncBusy.value = op;
  try {
    if (op === "Fetch") {
      await gitStore.fetchRemote();
      triggerFeedback("Fetch 已完成");
    } else if (op === "Pull") {
      await gitStore.pull();
      triggerFeedback("Pull 已完成");
    } else {
      await gitStore.push();
      triggerFeedback("Push 已完成");
    }
  } catch (err) {
    triggerFeedback(`失败: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    syncBusy.value = "";
  }
}

const quickCommitRef = ref<InstanceType<typeof GitQuickCommit>>();

async function focusCommitInput() {
  await nextTick();
  quickCommitRef.value?.focus();
}

function refreshRepositories() {
  void gitStore.refreshRepositories();
  triggerFeedback(`已扫描 ${gitStore.repositories.length} 个仓库状态`);
}
</script>

<template>
  <div class="git-card">
    <!-- LEFT RAIL: 仓库列表 (264px) -->
    <GitRepositoryPicker @refresh="refreshRepositories" />

    <!-- RIGHT MAIN WORKSPACE -->
    <section class="main-workspace">
      <!-- 顶栏：仓库信息 + 同步与提交操作 -->
      <header class="repo-command-header">
        <GitBranchCard />

        <div class="git-actions">
          <div v-if="feedbackText" class="action-feedback show">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="m3.5 8.5 3 3 6-7"/>
            </svg>
            <span>{{ feedbackText }}</span>
          </div>

          <button
            type="button"
            class="action-btn"
            :disabled="syncBusy !== '' || !gitStore.cwd()"
            @click="runSync('Fetch')"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M8 2.5v8M4.75 7.5 8 10.75 11.25 7.5M3 13.5h10"/>
            </svg>
            <span>Fetch</span>
          </button>

          <button
            type="button"
            class="action-btn"
            :disabled="syncBusy !== '' || !gitStore.cwd()"
            @click="runSync('Pull')"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M8 3v9M4.5 8.5 8 12l3.5-3.5"/>
            </svg>
            <span>Pull</span>
          </button>

          <button
            type="button"
            class="action-btn"
            :disabled="syncBusy !== '' || !gitStore.cwd()"
            @click="runSync('Push')"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M8 13V4M4.5 7.5 8 4l3.5 3.5"/>
            </svg>
            <span>Push</span>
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
        <aside class="changes-pane">
          <div class="changes-header">
            <div class="changes-title-wrap">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="#9aa3b2" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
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
              title="展开图谱"
              aria-label="展开图谱"
              @click="graphCollapsed = false"
            >
              <IconGitFork class="size-3.5" />
              <span>展开图谱</span>
            </button>
          </div>

          <GitChangesSection :open="true" :collapsible="false" />

          <GitQuickCommit ref="quickCommitRef" />
        </aside>

        <!-- 图谱面板（右侧，支持折叠与搜索） -->
        <div v-show="!graphCollapsed" class="graph-wrapper">
          <div class="graph-collapse-bar">
            <button
              type="button"
              class="collapse-trigger-btn"
              title="折叠图谱"
              aria-label="折叠图谱"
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
  grid-template-columns: 264px minmax(0, 1fr);
  background: var(--bg-card, #13161b);
  border: 1px solid var(--border-hair, #242934);
  overflow: hidden;
  font-family: var(--font-sans);
  color: var(--text-primary, #eceff4);
  font-size: 13px;
  line-height: 1.45;
}

.main-workspace {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg-card, #13161b);
}

.repo-command-header {
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-hair, #242934);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
  background: var(--bg-rail, #16191f);
}

.git-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.action-btn {
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  background: var(--bg-elevated, #1b1f27);
  border: 1px solid var(--border-hair, #242934);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary, #eceff4);
  transition: background 0.12s ease, border-color 0.12s ease;
  cursor: pointer;
}
.action-btn:hover:not(:disabled) {
  background: var(--bg-hover, #212630);
  border-color: var(--border-strong, #323947);
}
.action-btn.primary {
  background: var(--accent, #5e6ad2);
  border-color: var(--accent, #5e6ad2);
  color: #ffffff;
}
.action-btn.primary:hover:not(:disabled) {
  background: #6b77e0;
}
.action-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.action-feedback {
  font-size: 11.5px;
  color: var(--green, #58d68d);
  background: var(--green-soft, rgba(88, 214, 141, 0.14));
  padding: 2px 8px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

/* 顺序对换：左侧为变更（主区），右侧为图谱；支持图谱折叠 */
.split-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(320px, 1fr) minmax(320px, 1fr);
  transition: grid-template-columns 0.15s ease;
}

.split-body.graph-collapsed {
  grid-template-columns: 1fr;
}

.changes-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg-rail, #16191f);
  border-right: 1px solid var(--border-hair, #242934);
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
  background: var(--bg-card, #13161b);
  border-right: 1px solid var(--border-hair, #242934);
}

.collapse-trigger-btn {
  width: 18px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  color: var(--text-muted, #687283);
  background: none;
  border: none;
  cursor: pointer;
  transition: color 0.1s ease, background 0.1s ease;
}
.collapse-trigger-btn:hover {
  background: var(--bg-hover, #212630);
  color: var(--text-primary, #eceff4);
}

.graph-toggle-btn {
  height: 24px;
  padding: 0 7px;
  border-radius: 4px;
  background: var(--bg-elevated, #1b1f27);
  border: 1px solid var(--border-hair, #242934);
  font-size: 11px;
  color: var(--text-secondary, #9aa3b2);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}
.graph-toggle-btn:hover {
  background: var(--bg-hover, #212630);
  color: var(--text-primary, #eceff4);
}

.changes-header {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-hair, #242934);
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
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary, #eceff4);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.count-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--bg-hover, #212630);
  color: var(--text-secondary, #9aa3b2);
}

@media (max-width: 900px) {
  .git-card {
    grid-template-columns: 200px minmax(0, 1fr);
  }
}
@media (max-width: 700px) {
  .git-card {
    grid-template-columns: minmax(0, 1fr);
  }
  .split-body {
    grid-template-columns: 1fr;
  }
  .graph-wrapper {
    display: none;
  }
}
</style>
