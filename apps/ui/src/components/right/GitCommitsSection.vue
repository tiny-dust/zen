<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  computeGraphRows,
  fmtShortTime,
  isBranchTip,
  isMerge,
  laneColor,
  refBadges,
} from "@/components/right/git-graph";
import { useGitStore } from "@/stores/git";
import type { GitLogEntry } from "@vela/shared";

const gitStore = useGitStore();
const { t } = useI18n();
const gp = (key: string) => t(`git-panel.gitPanel.${key}`);

const query = ref("");
const selectedSha = ref("");

const filteredLog = computed(() => {
  const keyword = query.value.trim().toLowerCase();
  if (!keyword) return gitStore.log;
  return gitStore.log.filter(
    (entry) =>
      entry.subject.toLowerCase().includes(keyword) ||
      entry.author.toLowerCase().includes(keyword) ||
      entry.hash.toLowerCase().includes(keyword),
  );
});

const graphRows = computed(() => computeGraphRows(filteredLog.value));

function toggleCommit(entry: GitLogEntry) {
  if (selectedSha.value === entry.hash) {
    selectedSha.value = "";
  } else {
    selectedSha.value = entry.hash;
  }
}

watch(
  () => gitStore.cwd(),
  () => {
    selectedSha.value = "";
    query.value = "";
  },
);

const graphScope = computed({
  get: () => (gitStore.logRef ? gitStore.logRef : "all"),
  set: (val: string) => {
    selectedSha.value = "";
    void gitStore.setLogRef(val === "all" ? "" : val);
  },
});

function toggleScope() {
  if (graphScope.value === "all") {
    graphScope.value = gitStore.branch || "HEAD";
  } else {
    graphScope.value = "all";
  }
}
</script>

<template>
  <div class="graph-pane">
    <div class="pane-toolbar">
      <div class="pane-title-tabs">
        <button type="button" class="pane-tab active">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="4.5" cy="4" r="1.5"/><circle cx="4.5" cy="12" r="1.5"/><circle cx="11.5" cy="8" r="1.5"/>
            <path d="M4.5 5.5v5M10.2 7.2 5.8 4.8"/>
          </svg>
          <span>{{ t('panels.graphTab') }}</span>
        </button>
        <span class="count-pill tabular">{{ gitStore.branches.local.length }} {{ t('panels.branchesSection') }}</span>
      </div>

      <div class="graph-controls">
        <div class="search-box">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="#687283" stroke-width="1.5" stroke-linecap="round">
            <circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/>
          </svg>
          <input
            v-model="query"
            type="text"
            :placeholder="t('panels.searchCommits')"
            :aria-label="t('panels.searchCommits')"
          />
        </div>
        <button type="button" class="mini-select" @click="toggleScope">
          <span>{{ graphScope === 'all' ? '全部分支' : (gitStore.branch || '当前分支') }}</span>
          <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <path d="m4 6 4 4 4-4"/>
          </svg>
        </button>
      </div>
    </div>

    <div class="graph-list">
      <p v-if="gitStore.logLoading && !graphRows.length" class="empty-hint">
        {{ t('panels.loading') }}
      </p>
      <p v-else-if="!graphRows.length" class="empty-hint">
        {{
          query.trim()
            ? t('panels.noSearchResults')
            : !gitStore.cwd()
              ? t('panels.noGitRepositories')
              : t('panels.noCommits')
        }}
      </p>

      <div
        v-for="row in graphRows"
        :key="row.entry.hash"
        class="commit-row"
        :class="{
          selected: selectedSha === row.entry.hash,
          merge: isMerge(row)
        }"
        @click="toggleCommit(row.entry)"
      >
        <div class="graph-svg-cell">
          <svg width="38" height="38" viewBox="0 0 38 38">
            <line
              x1="14"
              y1="0"
              x2="14"
              y2="38"
              :stroke="laneColor(row.lane)"
              stroke-width="1.5"
            />
            <circle
              :cx="14"
              cy="19"
              :r="isBranchTip(row) ? 4.5 : 3.5"
              :fill="isMerge(row) ? '#13161b' : laneColor(row.lane)"
              :stroke="laneColor(row.lane)"
              stroke-width="1.5"
            />
          </svg>
        </div>

        <div class="commit-main">
          <span class="commit-msg">{{ row.entry.subject }}</span>
          <div v-if="refBadges(row.entry.refs).length" class="commit-refs">
            <span
              v-for="badge in refBadges(row.entry.refs)"
              :key="badge.label"
              class="ref-pill"
              :class="{ head: badge.kind === 'head' }"
            >
              {{ badge.label }}
            </span>
          </div>
        </div>

        <div class="commit-meta">
          <span class="commit-author">{{ row.entry.author }}</span>
          <span class="commit-time tabular mono">{{ fmtShortTime(row.entry.time) }}</span>
        </div>
      </div>

      <div v-if="gitStore.hasMoreLog" class="p-2">
        <button
          type="button"
          class="action-btn w-full justify-center"
          :disabled="gitStore.logLoading"
          @click="gitStore.loadMoreLog()"
        >
          {{ gitStore.logLoading ? t('panels.loading') : gp('loadMore') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.graph-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-right: 1px solid var(--border-hair, #242934);
  font-family: var(--font-sans);
}

.pane-toolbar {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-hair, #242934);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}

.pane-title-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
}

.pane-tab {
  height: 26px;
  padding: 0 9px;
  border-radius: 5px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary, #9aa3b2);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: none;
  border: none;
}
.pane-tab.active {
  background: var(--bg-active, #252b38);
  color: var(--text-primary, #eceff4);
}

.count-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--bg-hover, #212630);
  color: var(--text-secondary, #9aa3b2);
}

.graph-controls {
  display: flex;
  align-items: center;
  gap: 6px;
}

.search-box {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 26px;
  width: 176px;
  padding: 0 8px;
  background: var(--bg-input, #101318);
  border: 1px solid var(--border-hair, #242934);
  border-radius: 6px;
}
.search-box input {
  width: 100%;
  font-size: 11.5px;
  color: var(--text-primary, #eceff4);
  background: transparent;
  border: none;
  outline: none;
}
.search-box input::placeholder {
  color: var(--text-muted, #687283);
}

.mini-select {
  height: 26px;
  padding: 0 8px;
  border-radius: 5px;
  background: var(--bg-input, #101318);
  border: 1px solid var(--border-hair, #242934);
  font-size: 11.5px;
  color: var(--text-secondary, #9aa3b2);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}
.mini-select:hover {
  background: var(--bg-hover, #212630);
  color: var(--text-primary, #eceff4);
}

.graph-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 0;
}

.commit-row {
  display: grid;
  grid-template-columns: 38px minmax(0, 1fr) auto;
  align-items: center;
  padding: 0 12px 0 6px;
  height: 38px;
  cursor: pointer;
  border-left: 2px solid transparent;
  transition: background 0.1s ease;
}
.commit-row:hover {
  background: var(--bg-hover, #212630);
}
.commit-row.selected {
  background: var(--bg-active, #252b38);
  border-left-color: var(--accent, #5e6ad2);
}

.graph-svg-cell {
  height: 38px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.commit-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding-right: 8px;
}

.commit-msg {
  font-size: 12.5px;
  color: var(--text-primary, #eceff4);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.commit-row.merge .commit-msg {
  color: var(--text-secondary, #9aa3b2);
}

.commit-refs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.ref-pill {
  font-size: 10.5px;
  font-family: var(--font-mono);
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-elevated, #1b1f27);
  border: 1px solid var(--border-strong, #323947);
  color: var(--text-secondary, #9aa3b2);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ref-pill.head {
  background: var(--accent-soft, rgba(94, 106, 210, 0.16));
  border-color: rgba(94, 106, 210, 0.45);
  color: var(--accent-text, #a5b0ff);
}

.commit-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  line-height: 1.25;
  flex-shrink: 0;
}
.commit-author {
  font-size: 11px;
  color: var(--text-secondary, #9aa3b2);
}
.commit-time {
  font-size: 10.5px;
  color: var(--text-muted, #687283);
}

.empty-hint {
  padding: 16px;
  font-size: 12px;
  color: var(--text-muted, #687283);
  text-align: center;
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
}
</style>
