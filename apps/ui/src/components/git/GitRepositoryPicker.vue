<script setup lang="ts">
import { IconExternalLink, IconFolder, IconRefresh } from "@tabler/icons-vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useGitStore } from "@/stores/git";

const emit = defineEmits<{ selected: []; refresh: [] }>();
const git = useGitStore();
const { t } = useI18n();
const gp = (key: string) => t(`git-panel.gitPanel.${key}`);

const query = ref("");
const filters = ["all", "dirty", "sync"] as const;
const filter = ref<(typeof filters)[number]>("all");

const allRows = computed(() => {
  return git.repositories.map((repo) => {
    const target = git.pathForRepository(repo.path);
    const status = git.summaries[target];
    const branch = status?.branch ?? git.repositoryBranches[repo.path] ?? "";
    const dirty = status?.dirty ?? 0;
    const ahead = status?.ahead ?? 0;
    const behind = status?.behind ?? 0;
    const trees = git.treeCounts[repo.path] ?? 1;
    return { repo, branch, status, dirty, ahead, behind, trees };
  });
});

const totalDirtyCount = computed(() => {
  return allRows.value.reduce((acc, r) => acc + (r.dirty || 0), 0);
});

const dirtyCount = computed(() => allRows.value.filter((r) => r.dirty > 0).length);
const syncCount = computed(() => allRows.value.filter((r) => r.ahead > 0 || r.behind > 0).length);

const rows = computed(() => {
  const q = query.value.trim().toLowerCase();
  return allRows.value.filter(({ repo, branch, dirty, ahead, behind }) => {
    if (filter.value === "dirty" && dirty === 0) return false;
    if (filter.value === "sync" && ahead === 0 && behind === 0) return false;
    return !q || [repo.name, repo.relativePath, branch].some((text) => text.toLowerCase().includes(q));
  });
});

function select(path: string) {
  if (git.mutationBusy) return;
  void git.selectRepository(path, true);
  emit("selected");
}

function filterLabel(item: (typeof filters)[number]): string {
  if (item === "all") return `${gp("all")} ${git.repositories.length}`;
  if (item === "dirty") return `${gp("dirty")} ${dirtyCount.value}`;
  return `${gp("sync")} ${syncCount.value}`;
}
</script>

<template>
  <aside class="repo-rail" :aria-label="gp('repos')">
    <div class="rail-header">
      <div class="rail-title-row">
        <div class="rail-title">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
            <path d="M2 3.5A1.5 1.5 0 0 1 3.5 2h9A1.5 1.5 0 0 1 14 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5v-9Z"/>
            <path d="M5.5 5.5v5M10.5 6.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM10.5 6.5c0 2-5 1.5-5 3.5"/>
          </svg>
          <span>{{ gp('repos') }}</span>
          <span class="count-pill tabular">{{ git.repositories.length }}</span>
        </div>
        <button
          type="button"
          class="icon-btn"
          :title="t('panels.rescanGitRepositories')"
          :aria-label="t('panels.rescanGitRepositories')"
          :disabled="git.repositoriesLoading || git.mutationBusy || git.summariesLoading"
          @click="emit('refresh')"
        >
          <IconRefresh class="size-3.5" :class="{ 'animate-spin': git.repositoriesLoading || git.summariesLoading }" />
        </button>
      </div>

      <div class="search-box">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="#687283" stroke-width="1.5" stroke-linecap="round">
          <circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/>
        </svg>
        <input v-model="query" type="text" :placeholder="gp('repoSearch')" :aria-label="gp('repoSearch')" />
      </div>

      <div class="filter-pills">
        <button
          v-for="item in filters"
          :key="item"
          type="button"
          class="filter-pill"
          :class="{ active: filter === item }"
          @click="filter = item"
        >
          {{ filterLabel(item) }}
        </button>
      </div>
    </div>

    <div class="repo-list">
      <p v-if="!rows.length" class="empty-hint" role="status">
        {{ git.repositoriesLoading || git.summariesLoading ? t('panels.loading') : git.repositories.length ? gp('noMatch') : t('panels.noGitRepositories') }}
      </p>

      <button
        v-for="{ repo, status, branch, dirty, ahead, behind, trees } in rows"
        :key="repo.path"
        type="button"
        class="repo-item"
        :class="{ active: repo.path === git.selectedRepositoryPath }"
        :title="repo.path"
        @click="select(repo.path)"
      >
        <div class="repo-row-top">
          <div class="repo-name-wrap">
            <span
              class="repo-dot"
              :class="dirty > 0 ? 'dirty' : (ahead > 0 || behind > 0 ? 'sync' : 'clean')"
            />
            <span class="repo-name">{{ repo.relativePath === '.' ? repo.name : repo.relativePath }}</span>
          </div>
          <div class="repo-badges">
            <span v-if="dirty > 0" class="badge-dirty tabular">+{{ dirty }}</span>
            <span v-if="trees > 1" class="badge-wt tabular">{{ trees }} WT</span>
          </div>
        </div>

        <div class="repo-row-bottom">
          <span class="repo-branch">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="5" cy="4" r="1.5"/><circle cx="5" cy="12" r="1.5"/><circle cx="11.5" cy="6.5" r="1.5"/>
              <path d="M5 5.5v5M11.5 8c0 2-6.5 1.2-6.5 3"/>
            </svg>
            <span class="truncate mono">{{ branch || t('panels.unknownGitBranch') }}</span>
          </span>
          <span
            class="repo-sync tabular"
            :class="{ 'has-diff': ahead > 0 || behind > 0 }"
          >
            {{ ahead > 0 || behind > 0 ? `${ahead > 0 ? '↑' + ahead : ''} ${behind > 0 ? '↓' + behind : ''}`.trim() : (status ? gp('clean') : '—') }}
          </span>
        </div>
      </button>
    </div>

    <div class="rail-footer">
      <span class="truncate max-w-[160px]">{{ git.workspacePath || '~/Workspace' }}</span>
      <span class="tabular font-medium">{{ totalDirtyCount > 0 ? `${totalDirtyCount} 处未提交` : gp('clean') }}</span>
    </div>
  </aside>
</template>

<style scoped>
.repo-rail {
  width: 100%;
  height: 100%;
  background: var(--bg-rail, #16191f);
  border-right: 1px solid var(--border-hair, #242934);
  display: flex;
  flex-direction: column;
  min-height: 0;
  font-family: var(--font-sans);
  color: var(--text-primary, #eceff4);
}

.rail-header {
  padding: 12px 12px 10px;
  border-bottom: 1px solid var(--border-hair, #242934);
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}

.rail-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.rail-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  font-weight: 600;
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

.icon-btn {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary, #9aa3b2);
  transition: background 0.12s ease, color 0.12s ease;
}
.icon-btn:hover {
  background: var(--bg-hover, #212630);
  color: var(--text-primary, #eceff4);
}

.search-box {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 28px;
  padding: 0 9px;
  background: var(--bg-input, #101318);
  border: 1px solid var(--border-hair, #242934);
  border-radius: 6px;
  transition: border-color 0.12s ease;
}
.search-box:focus-within {
  border-color: var(--accent, #5e6ad2);
}
.search-box input {
  width: 100%;
  font-size: 12px;
  color: var(--text-primary, #eceff4);
  outline: none;
  background: transparent;
  border: none;
}
.search-box input::placeholder {
  color: var(--text-muted, #687283);
}

.filter-pills {
  display: flex;
  gap: 4px;
}

.filter-pill {
  flex: 1;
  height: 24px;
  border-radius: 5px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-secondary, #9aa3b2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  transition: background 0.12s ease, color 0.12s ease;
}
.filter-pill:hover {
  background: var(--bg-hover, #212630);
  color: var(--text-primary, #eceff4);
}
.filter-pill.active {
  background: var(--accent-soft, rgba(94, 106, 210, 0.16));
  color: var(--accent-text, #a5b0ff);
}

.repo-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.empty-hint {
  padding: 12px 8px;
  font-size: 11.5px;
  color: var(--text-muted, #687283);
  text-align: center;
}

.repo-item {
  width: 100%;
  text-align: left;
  padding: 8px 9px;
  border-radius: 7px;
  border: 1px solid transparent;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: background 0.12s ease, border-color 0.12s ease;
  position: relative;
  background: transparent;
}
.repo-item:hover {
  background: var(--bg-hover, #212630);
}
.repo-item.active {
  background: var(--bg-active, #252b38);
  border-color: rgba(94, 106, 210, 0.45);
}
.repo-item.active::before {
  content: "";
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 2.5px;
  border-radius: 2px;
  background: var(--accent, #5e6ad2);
}

.repo-row-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.repo-name-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.repo-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.repo-dot.dirty { background: var(--amber, #f0b429); }
.repo-dot.clean { background: var(--green, #58d68d); }
.repo-dot.sync { background: var(--accent-text, #a5b0ff); }

.repo-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary, #eceff4);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.repo-badges {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.badge-dirty {
  font-size: 11px;
  font-weight: 600;
  padding: 0 5px;
  height: 17px;
  line-height: 17px;
  border-radius: 4px;
  background: var(--amber-soft, rgba(240, 180, 41, 0.14));
  color: var(--amber, #f0b429);
}

.badge-wt {
  font-size: 10.5px;
  font-weight: 500;
  padding: 0 5px;
  height: 17px;
  line-height: 17px;
  border-radius: 4px;
  background: rgba(154, 163, 178, 0.12);
  color: var(--text-secondary, #9aa3b2);
}

.repo-row-bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-left: 13px;
}

.repo-branch {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--text-secondary, #9aa3b2);
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.repo-sync {
  font-size: 11px;
  color: var(--text-muted, #687283);
  flex-shrink: 0;
}
.repo-sync.has-diff {
  color: var(--accent-text, #a5b0ff);
  font-weight: 500;
}

.rail-footer {
  padding: 8px 12px;
  border-top: 1px solid var(--border-hair, #242934);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--text-muted, #687283);
  flex-shrink: 0;
}
</style>
