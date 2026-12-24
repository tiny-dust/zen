<script setup lang="ts">
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { IconCheck, IconChevronDown } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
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

const scopeOpen = ref(false);
const graphList = ref<HTMLElement>();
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
    scopeOpen.value = false;
  },
);

// HEAD 跟随当前工作树；具体分支使用完整 ref，避免本地、远端和标签同名时读错历史。
const graphLabel = computed(() => {
  if (!gitStore.logRef) return t("panels.allBranches");
  if (gitStore.logRef === "HEAD") return gitStore.branch || gp("currentBranch");
  return gitStore.logRef.replace(/^refs\/(heads|remotes)\//, "");
});

const scopeGroups = computed(() => [
  {
    heading: "",
    items: [
      { value: "all", label: t("panels.allBranches") },
      { value: "HEAD", label: gp("currentBranch") },
    ],
  },
  {
    heading: t("panels.localBranches"),
    items: gitStore.branches.local.map(({ name }) => ({ value: `refs/heads/${name}`, label: name })),
  },
  {
    heading: t("panels.remoteBranches"),
    items: gitStore.branches.remote
      .filter(({ name }) => name !== "HEAD" && !name.endsWith("/HEAD"))
      .map(({ name }) => ({ value: `refs/remotes/${name}`, label: name })),
  },
]);

function selectScope(value: string) {
  scopeOpen.value = false;
  void gitStore.setLogRef(value === "all" ? "" : value);
}

watch(() => gitStore.logRef, () => {
  selectedSha.value = "";
  if (graphList.value) graphList.value.scrollTop = 0;
});
</script>

<template>
  <div class="graph-pane">
    <div class="pane-toolbar">
      <div class="pane-title-tabs">
        <h3 class="pane-tab active">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="4.5" cy="4" r="1.5"/><circle cx="4.5" cy="12" r="1.5"/><circle cx="11.5" cy="8" r="1.5"/>
            <path d="M4.5 5.5v5M10.2 7.2 5.8 4.8"/>
          </svg>
          <span>{{ t('panels.graphTab') }}</span>
        </h3>
        <span class="count-pill tabular">{{ gitStore.branches.local.length }} {{ t('panels.branchesSection') }}</span>
      </div>

      <div class="graph-controls">
        <div class="search-box">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="var(--color-dim)" stroke-width="1.5" stroke-linecap="round">
            <circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/>
          </svg>
          <Input variant="bare"
            v-model="query"
            type="text"
            :placeholder="t('panels.searchCommits')"
            :aria-label="t('panels.searchCommits')"
          />
        </div>
        <Popover v-model:open="scopeOpen">
          <PopoverTrigger as-child>
            <Button variant="bare" type="button" class="mini-select" :aria-label="`${t('panels.filterBranches')} · ${graphLabel}`" :title="graphLabel">
              <span class="truncate">{{ graphLabel }}</span>
              <IconChevronDown class="size-3 shrink-0" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" class="w-72 p-0" :aria-label="t('panels.filterBranches')">
            <Command :model-value="gitStore.logRef || 'all'" class="h-auto max-h-[min(340px,var(--reka-popover-content-available-height))]">
              <CommandInput auto-focus :placeholder="t('panels.filterBranches')" />
              <CommandList class="flex-auto" :aria-label="t('panels.filterBranches')">
                <CommandGroup v-for="group in scopeGroups" :key="group.heading" :heading="group.heading" class="scope-group">
                  <CommandItem v-for="item in group.items" :key="item.value" :value="item.value"
                    :keywords="[item.label, group.heading]" :title="item.label" @select="selectScope(item.value)">
                    <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
                    <IconCheck v-if="item.value === (gitStore.logRef || 'all')" class="size-3.5" aria-hidden="true" />
                  </CommandItem>
                </CommandGroup>
                <p v-if="gitStore.branchesLoading" role="status" class="p-2 text-center text-xs text-[var(--color-mut)]">{{ t('panels.loading') }}</p>
                <CommandEmpty v-else>{{ t('panels.noBranches') }}</CommandEmpty>
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
      </div>
    </div>

    <div ref="graphList" class="graph-list">
      <div v-if="gitStore.logError" class="empty-hint" role="alert">
        <p class="break-all text-[var(--color-err)]">{{ gitStore.logError }}</p>
        <Button variant="bare" type="button" class="action-btn mt-1" :disabled="gitStore.logLoading" @click="gitStore.refreshLog()">{{ t('panels.retry') }}</Button>
      </div>
      <p v-else-if="gitStore.logLoading && !graphRows.length" class="empty-hint">
        {{ t('panels.loading') }}
      </p>
      <p v-else-if="!graphRows.length" class="empty-hint">
        {{
          query.trim()
            ? t('panels.noSearchResults')
            : !gitStore.cwd()
              ? t('panels.noGitRepositories')
              : gitStore.logRef.startsWith('refs/remotes/') && !gitStore.log.length
                ? t('panels.remoteHistoryUnavailable')
                : t('panels.noCommits')
        }}
      </p>

      <Button variant="bare"
        v-for="row in graphRows"
        type="button"
        :aria-expanded="selectedSha === row.entry.hash"
        :title="row.entry.subject"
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
              :fill="isMerge(row) ? 'var(--color-panel)' : laneColor(row.lane)"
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
        <span v-if="selectedSha === row.entry.hash" class="commit-hash">{{ row.entry.hash }}</span>
      </Button>

      <div v-if="gitStore.hasMoreLog" class="p-2">
        <Button variant="bare"
          type="button"
          class="action-btn w-full justify-center"
          :disabled="gitStore.logLoading"
          @click="gitStore.loadMoreLog()"
        >
          {{ gitStore.logLoading ? t('panels.loading') : gp('loadMore') }}
        </Button>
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
  border-right: 1px solid var(--color-line);
  font-family: var(--font-sans);
}

.pane-toolbar {
  flex-wrap: wrap;
  padding: 8px 12px;
  border-bottom: 1px solid var(--color-line);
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
  height: var(--control-h-sm);
  padding: 0 9px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  font-weight: 500;
  color: var(--color-mut);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: none;
  border: none;
}
.pane-tab.active {
  background: var(--color-menu-active);
  color: var(--color-txt);
}

.count-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--color-menu-hover);
  color: var(--color-mut);
}

.graph-controls {
  min-width: 0;
  flex: 1 1 240px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.search-box {
  min-width: 0;
  flex: 1;
  display: flex;
  align-items: center;
  gap: 7px;
  height: var(--control-h-sm);
  width: 176px;
  padding: 0 8px;
  background: var(--color-input-bg);
  border: 1px solid var(--color-line);
  border-radius: var(--radius-sm);
}
.search-box:focus-within { border-color: var(--ring); }
.search-box input {
  min-width: 0;
  width: 100%;
  font-size: 12px;
  color: var(--color-txt);
  background: transparent;
  border: none;
  outline: none;
}
.search-box input::placeholder {
  color: var(--color-dim);
}

.scope-group:not(:has([role="option"])) { display: none; }

.mini-select {
  min-width: 0;
  max-width: min(48%, 18rem);
  height: var(--control-h-sm);
  padding: 0 8px;
  border-radius: var(--radius-sm);
  background: var(--color-input-bg);
  border: 1px solid var(--color-line);
  font-size: 12px;
  color: var(--color-mut);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}
.mini-select:hover {
  background: var(--color-menu-hover);
  color: var(--color-txt);
}

.graph-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 0;
}

.commit-row {
  display: grid;
  grid-template-columns: 38px minmax(0, 1fr) minmax(0, 25%);
  align-items: center;
  padding: 0 12px 0 6px;
  height: 38px;
  cursor: pointer;
  text-align: left;
  width: 100%;
  transition: background 0.1s ease;
}
.commit-row:hover {
  background: var(--color-menu-hover);
}
.commit-row.selected {
  background: var(--color-menu-active);
  height: auto;
  padding-block: 6px;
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
  font-size: 13px;
  color: var(--color-txt);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.commit-row.merge .commit-msg {
  color: var(--color-mut);
}

.commit-refs {
  max-width: 42%;
  overflow: hidden;
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.ref-pill {
  white-space: nowrap;
  font-size: 11px;
  font-family: var(--font-mono);
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--color-raise);
  border: 1px solid var(--color-line-strong);
  color: var(--color-mut);
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ref-pill.head {
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  border-color: color-mix(in srgb, var(--color-accent) 45%, transparent);
  color: var(--color-accent);
}

.commit-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  line-height: 1.25;
  flex-shrink: 0;
}
.commit-author, .commit-time { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.commit-author {
  font-size: 11px;
  color: var(--color-mut);
}
.commit-time {
  font-size: 11px;
  color: var(--color-dim);
}

.empty-hint {
  padding: 16px;
  font-size: 12px;
  color: var(--color-dim);
  text-align: center;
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
}
.selected .commit-main, .selected .commit-refs { flex-wrap: wrap; }
.selected .commit-refs, .selected .commit-author, .selected .commit-time, .selected .ref-pill, .selected .commit-msg {
  white-space: normal;
  overflow-wrap: anywhere;
  max-width: 100%;
}
.commit-hash {
  grid-column: 2 / -1;
  font: 11px/1.5 var(--font-mono);
  color: var(--color-mut);
  overflow-wrap: anywhere;
  user-select: text;
}
@container inspector (max-width: 360px) {
  .commit-row { grid-template-columns: 26px minmax(0,1fr) minmax(0,25%); padding-inline: 4px; }
  .commit-row:not(.selected) .commit-refs { display: none; }
}
</style>
