<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { IconChevronDown as ChevronDown, IconGitFork as GitGraphIcon, IconGitBranch as GitBranch, IconRefresh as RefreshCw, IconSearch as Search, IconTag as TagIcon } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import FileLabel from "@/components/files/FileLabel.vue";
import DiffView from "@/components/right/DiffView.vue";
import {
  BADGE_CLS,
  GRAPH_DOT_R,
  GRAPH_ROW_H,
  GRAPH_STROKE,
  MAX_BADGES,
  computeGraphRows,
  detailRowCls,
  fileBadge,
  fmtParents,
  fmtShortTime,
  fmtTime,
  inEdgePath,
  isBranchTip,
  isMerge,
  laneColor,
  laneX,
  outEdgePath,
  refBadges,
  svgWidth,
  throughLines,
} from "@/components/right/git-graph";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useGitStore } from "@/stores/git";

import type { GitCommitDetail, GitLogEntry } from "@vela/shared";

/** Git 面板「提交历史」：分支筛选 + 搜索已加载提交 + 泳道图谱 + 行内展开提交详情与文件 diff */

const gitStore = useGitStore();
const { t } = useI18n();

/** 搜索只过滤已加载的提交（标题 / 作者 / SHA），不做后端分页查询 */
const query = ref("");

const filteredLog = computed(() => {
  const keyword = query.value.trim().toLowerCase();
  if (!keyword) {
    return gitStore.log;
  }
  return gitStore.log.filter(
    (entry) =>
      entry.subject.toLowerCase().includes(keyword) ||
      entry.author.toLowerCase().includes(keyword) ||
      entry.hash.toLowerCase().includes(keyword),
  );
});

/** 先按搜索过滤再算泳道：过滤后的历史保持连续，不会出现悬空连线 */
const graphRows = computed(() => computeGraphRows(filteredLog.value));

/** 展开态与详情缓存（按 hash 懒加载一次） */
const expandedHash = ref("");
const details = ref(new Map<string, GitCommitDetail>());
const loadingHash = ref("");

/** 详情内文件 diff：key = `${hash}:${path}`，懒加载缓存 */
const openFiles = ref(new Set<string>());
const fileDiffs = ref(new Map<string, string>());
const loadingFile = ref("");

function fileKey(hash: string, path: string): string {
  return `${hash}:${path}`;
}

async function toggleFile(hash: string, path: string) {
  const root = gitStore.cwd();
  if (!root) return;
  const key = fileKey(hash, path);
  if (openFiles.value.has(key)) {
    const next = new Set(openFiles.value);
    next.delete(key);
    openFiles.value = next;
    return;
  }
  openFiles.value = new Set([...openFiles.value, key]);
  if (fileDiffs.value.has(key)) {
    return;
  }
  loadingFile.value = key;
  try {
    const zen = window.vela;
    const diff = zen?.git ? await zen.git.commitFileDiff(root, hash, path) : null;
    if (gitStore.cwd() === root) fileDiffs.value.set(key, diff ?? "");
  } finally {
    if (gitStore.cwd() === root && loadingFile.value === key) {
      loadingFile.value = "";
    }
  }
}

async function toggle(entry: GitLogEntry) {
  const root = gitStore.cwd();
  if (!root) return;
  if (expandedHash.value === entry.hash) {
    expandedHash.value = "";
    return;
  }
  expandedHash.value = entry.hash;
  if (details.value.has(entry.hash)) {
    return;
  }
  loadingHash.value = entry.hash;
  try {
    const zen = window.vela;
    const detail = zen?.git
      ? await zen.git.commitDetail(root, entry.hash)
      : null;
    if (detail && gitStore.cwd() === root) {
      details.value.set(entry.hash, detail);
    }
  } finally {
    if (gitStore.cwd() === root && loadingHash.value === entry.hash) {
      loadingHash.value = "";
    }
  }
}

watch(() => gitStore.cwd(), () => {
  expandedHash.value = "";
  details.value = new Map();
  loadingHash.value = "";
  openFiles.value = new Set();
  fileDiffs.value = new Map();
  loadingFile.value = "";
  query.value = "";
});

/** 分支筛选值：Select 不接受空串 value，用 "all" 哨兵映射 ""（= --all） */
const branchFilter = computed({
  get: () => gitStore.logRef || "all",
  set: (value: string) => {
    void gitStore.setLogRef(value === "all" ? "" : value);
  },
});
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-1.5">
    <!-- 分支区头：标题 + 分支筛选 + 刷新 -->
    <div class="flex min-w-0 flex-none items-center gap-1">
      <span class="flex-none text-[12px] font-semibold text-[var(--color-txt-strong)]">
        {{ t("panels.branchesSection") }}
      </span>
      <div class="min-w-0 flex-1">
        <Select v-model="branchFilter">
          <SelectTrigger
            size="sm"
            class="w-full gap-1 rounded-[var(--radius-sm)] text-[11px]"
            :aria-label="t('panels.filterBranches')"
            :title="t('panels.filterBranches')"
          >
            <GitBranch class="size-3 flex-none text-[var(--color-mut)]" aria-hidden="true" />
            <SelectValue :placeholder="t('panels.filterBranches')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{{ t("panels.allBranches") }}</SelectItem>
            <SelectGroup>
              <SelectLabel>{{ t("panels.localBranches") }}</SelectLabel>
              <SelectItem v-for="branch in gitStore.branches.local" :key="branch.name" :value="branch.name">
                {{ branch.name }}{{ branch.current ? t("panels.currentBranchSuffix") : "" }}
              </SelectItem>
            </SelectGroup>
            <SelectGroup v-if="gitStore.branches.remote.length">
              <SelectLabel>{{ t("panels.remoteBranches") }}</SelectLabel>
              <SelectItem
                v-for="branch in gitStore.branches.remote"
                :key="branch.name"
                :value="branch.name"
              >
                {{ branch.name }}
              </SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        class="flex-none"
        :aria-label="gitStore.logLoading ? t('panels.refreshing') : t('panels.refreshHistory')"
        :title="t('panels.refresh')"
        @click="gitStore.refreshLog()"
      >
        <RefreshCw :class="gitStore.logLoading ? 'animate-spin' : ''" />
      </Button>
    </div>

    <!-- 搜索：只过滤已加载的提交 -->
    <div class="relative flex-none">
      <Search
        class="pointer-events-none absolute left-1.5 top-1/2 size-3 -translate-y-1/2 text-[var(--color-dim)]"
        aria-hidden="true"
      />
      <Input
        v-model="query"
        variant="default"
        class="h-7 rounded-[var(--radius-sm)] pl-6 text-[11px] placeholder:text-[var(--color-composer-placeholder)]"
        :placeholder="t('panels.searchCommits')"
        :aria-label="t('panels.searchCommits')"
      />
    </div>

    <div class="min-h-0 flex-1 overflow-auto">
      <p
        v-if="gitStore.logLoading && !graphRows.length"
        class="m-0 px-1 py-2 text-[12px] text-[var(--color-dim)]"
      >
        {{ t("panels.loading") }}
      </p>
      <p
        v-else-if="!graphRows.length"
        class="m-0 flex items-center gap-1.5 px-1 py-2 text-[12px] text-[var(--color-dim)]"
      >
        <GitGraphIcon class="size-3.5 flex-none" aria-hidden="true" />
        {{
          query.trim()
            ? t("panels.noSearchResults")
            : !gitStore.cwd()
              ? t("panels.noGitRepositories")
              : t("panels.noCommits")
        }}
      </p>
      <template v-else>
        <template v-for="row in graphRows" :key="row.entry.hash">
      <!-- 提交行：摘要 + ref 徽标在左，作者/时间右列；点击展开/折叠详情 -->
      <Button
        variant="ghost"
        class="flex h-9 w-full items-center justify-start gap-2 rounded-[var(--radius-sm)] pl-1 pr-1.5 text-left font-normal"
        :class="
          expandedHash === row.entry.hash
            ? 'bg-[var(--color-menu-active)] hover:bg-[var(--color-menu-active)] dark:hover:bg-[var(--color-menu-active)] aria-expanded:bg-[var(--color-menu-active)]'
            : 'hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)]'
        "
        :aria-expanded="expandedHash === row.entry.hash"
        @click="toggle(row.entry)"
      >
        <svg
          :style="{ width: `${svgWidth(row.laneCount)}px`, height: `${GRAPH_ROW_H}px` }"
          class="flex-none self-center"
          aria-hidden="true"
        >
          <!-- 贯穿泳道：上下方被同一条线占用、不经过圆点的支线保持连续 -->
          <line
            v-for="lane in row.passThrough"
            :key="`th-${lane}`"
            :x1="laneX(lane)"
            :x2="laneX(lane)"
            y1="0"
            y2="100%"
            :stroke="laneColor(lane)"
            :stroke-width="GRAPH_STROKE"
          />
          <path
            v-for="(edge, index) in row.inEdges"
            :key="`in-${index}`"
            :d="inEdgePath(edge)"
            :stroke="laneColor(edge.color)"
            :stroke-width="GRAPH_STROKE"
            fill="none"
          />
          <path
            v-for="(edge, index) in row.outEdges"
            :key="`out-${index}`"
            :d="outEdgePath(edge)"
            :stroke="laneColor(edge.color)"
            :stroke-width="GRAPH_STROKE"
            fill="none"
          />
          <!-- 分支尖端（HEAD 所在提交）加光环；合并提交画空心圆 -->
          <circle
            v-if="isBranchTip(row)"
            :cx="laneX(row.lane)"
            :cy="GRAPH_ROW_H / 2"
            :r="GRAPH_DOT_R + 3.5"
            fill="none"
            :stroke="laneColor(row.lane)"
            stroke-opacity="0.35"
            :stroke-width="GRAPH_STROKE"
          />
          <circle
            :cx="laneX(row.lane)"
            :cy="GRAPH_ROW_H / 2"
            :r="GRAPH_DOT_R"
            :fill="row.entry.parents.length > 1 ? 'var(--color-bg)' : laneColor(row.lane)"
            :stroke="laneColor(row.lane)"
            :stroke-width="GRAPH_STROKE"
          />
        </svg>
        <div class="flex min-w-0 flex-1 items-center gap-1.5">
          <p
            class="m-0 min-w-0 flex-1 truncate text-[12px]"
            :class="isMerge(row) ? 'text-[var(--color-dim)]' : 'text-[var(--color-txt)]'"
            :title="row.entry.subject"
          >
            {{ row.entry.subject }}
          </p>
          <Tag
            size="compact"
            variant="secondary"
            v-for="badge in refBadges(row.entry.refs).slice(0, MAX_BADGES)"
            :key="badge.label"
            class="max-w-[45%] border"
            :class="BADGE_CLS[badge.kind]"
            :title="badge.label"
          >
            <template #icon>
              <TagIcon v-if="badge.kind === 'tag'" aria-hidden="true" />
              <GitBranch v-else aria-hidden="true" />
            </template>
            <span class="truncate">{{ badge.label }}</span>
          </Tag>
          <span
            v-if="refBadges(row.entry.refs).length > MAX_BADGES"
            class="flex-none text-[10px] text-[var(--color-dim)]"
          >
            +{{ refBadges(row.entry.refs).length - MAX_BADGES }}
          </span>
        </div>
        <!-- 右列：作者 / 时间（窄面板时按 45% 上限收缩并截断） -->
        <div class="flex max-w-[45%] flex-none flex-col items-end justify-center gap-0.5">
          <span class="w-full truncate text-right text-[11px] text-[var(--color-mut)]" :title="row.entry.author">
            {{ row.entry.author }}
          </span>
          <span
            class="flex-none font-[family-name:var(--font-mono)] text-[10px] text-[var(--color-dim)]"
            :title="fmtTime(row.entry.time)"
          >
            {{ fmtShortTime(row.entry.time) }}
          </span>
        </div>
      </Button>

      <!-- 详情：泳道竖线穿过，时间轴保持连贯；卡片样式与列表行拉开层次 -->
      <div
        v-if="expandedHash === row.entry.hash"
        class="flex items-stretch rounded-lg border border-[var(--color-line-strong)] bg-[var(--color-notice-bg)] pl-1.5 shadow-[var(--shadow-composer)]"
      >
        <div
          class="relative flex-none"
          :style="{ width: `${svgWidth(row.laneCount)}px` }"
          aria-hidden="true"
        >
          <svg class="absolute inset-0 h-full w-full">
            <line
              v-for="(line, index) in throughLines(row)"
              :key="index"
              :x1="line.x"
              :x2="line.x"
              y1="0"
              y2="100%"
              :stroke="line.color"
              :stroke-width="GRAPH_STROKE"
            />
          </svg>
        </div>

        <div class="min-w-0 flex-1 overflow-hidden px-2.5 py-2.5">
          <p v-if="loadingHash === row.entry.hash" class="m-0 text-[11px] text-[var(--color-dim)]">
            {{ t("panels.loadingCommitDetail") }}
          </p>
          <p
            v-else-if="!details.get(row.entry.hash)"
            class="m-0 text-[11px] text-[var(--color-dim)]"
          >
            {{ t("panels.commitDetailFailed") }}
          </p>
          <template v-else>
            <p
              class="m-0 mb-1.5 whitespace-pre-wrap break-words font-[family-name:var(--font-mono)] text-[11px] leading-[1.7] text-[var(--color-txt)]"
            >{{ details.get(row.entry.hash)!.body }}</p>
            <p :class="detailRowCls">
              Commit: <span class="text-[var(--color-txt)]">{{ details.get(row.entry.hash)!.hash }}</span>
            </p>
            <p :class="detailRowCls">Parents: {{ fmtParents(details.get(row.entry.hash)!.parents) }}</p>
            <p :class="detailRowCls">
              Author: {{ details.get(row.entry.hash)!.author }}
              &lt;{{ details.get(row.entry.hash)!.authorEmail }}&gt;
            </p>
            <p :class="detailRowCls">
              Committer: {{ details.get(row.entry.hash)!.committer }}
              &lt;{{ details.get(row.entry.hash)!.committerEmail }}&gt;
            </p>
            <p :class="detailRowCls">Date: {{ fmtTime(details.get(row.entry.hash)!.authorTime) }}</p>
            <p
              v-if="details.get(row.entry.hash)!.files.length"
              class="m-0 mt-1.5 text-[10px] text-[var(--color-dim)]"
            >
              {{ t("panels.changedFilesCount", { n: details.get(row.entry.hash)!.files.length }) }}
            </p>
            <div class="mt-0.5 flex flex-col">
              <template
                v-for="file in details.get(row.entry.hash)!.files"
                :key="file.path"
              >
                <Button
                  variant="ghost"
                  class="flex h-auto items-center justify-start gap-1.5 rounded-md px-0.5 py-[2px] text-left font-normal text-[11px] md:text-[11px] hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)] aria-expanded:bg-transparent"
                  :aria-expanded="openFiles.has(fileKey(row.entry.hash, file.path))"
                  @click="toggleFile(row.entry.hash, file.path)"
                >
                  <ChevronDown
                    class="size-3 flex-none text-[var(--color-dim)] transition-transform duration-[var(--motion-fast)]"
                    :class="openFiles.has(fileKey(row.entry.hash, file.path)) ? '' : '-rotate-90'"
                    aria-hidden="true"
                  />
                  <span
                    class="w-3 flex-none text-center font-[family-name:var(--font-mono)] text-[10px]"
                    :class="fileBadge(file.status).cls"
                  >{{ fileBadge(file.status).text }}</span>
                  <FileLabel
                    :path="file.path"
                    class="flex-1 font-[family-name:var(--font-mono)] text-[var(--color-txt)]"
                  />
                  <span class="flex flex-none items-center gap-1 font-[family-name:var(--font-mono)] text-[10px]">
                    <span v-if="file.add" class="text-[var(--color-add)]">+{{ file.add }}</span>
                    <span v-if="file.del" class="text-[var(--color-del)]">-{{ file.del }}</span>
                  </span>
                </Button>
                <!-- 文件 patch：点击行内展开 -->
                <div
                  v-if="openFiles.has(fileKey(row.entry.hash, file.path))"
                  class="mb-1 ml-4 flex max-h-72 overflow-hidden"
                >
                  <p
                    v-if="loadingFile === fileKey(row.entry.hash, file.path)"
                    class="m-0 py-1 text-[11px] text-[var(--color-dim)]"
                  >
                    {{ t("panels.loadingDiff") }}
                  </p>
                  <template v-else>
                    <p
                      v-if="!fileDiffs.get(fileKey(row.entry.hash, file.path))"
                      class="m-0 py-1 text-[11px] text-[var(--color-dim)]"
                    >
                      {{ t("panels.noDiffContent") }}
                    </p>
                    <DiffView
                      v-else
                      :diff="fileDiffs.get(fileKey(row.entry.hash, file.path))!"
                      :path="file.path"
                      class="min-h-0"
                    />
                  </template>
                </div>
              </template>
            </div>
          </template>
        </div>
      </div>
        </template>
      </template>
    </div>
  </div>
</template>
