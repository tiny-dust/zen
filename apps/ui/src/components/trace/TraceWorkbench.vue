<script setup lang="ts">
import {
  IconChevronDown as ChevronDown,
  IconChevronUp as ChevronUp,
  IconArrowsMaximize as Maximize,
  IconArrowsMinimize as Minimize,
  IconLayoutSidebarRight as SidebarRight,
  IconSearch as SearchIcon,
  IconX as X,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { buildTraceDocument } from "@/lib/trace/document";
import { formatDuration, formatTokens } from "@/lib/trace/format";
import { ALL_GROUP_ID, buildTraceGroups } from "@/lib/trace/groups";
import { filterTraceDocument, type TraceKindFilter } from "@/lib/trace/queries";
import { useAgentsStore } from "@/stores/agents";
import { useChatStore } from "@/stores/chat";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";
import type { DiscussionSummary } from "@vela/shared";

import TraceAgentGroups from "./TraceAgentGroups.vue";
import TraceGraph from "./TraceGraph.vue";
import TraceInspector from "./TraceInspector.vue";
import TraceRawView from "./TraceRawView.vue";
import TraceThinkingView from "./TraceThinkingView.vue";
import TraceTimeline from "./TraceTimeline.vue";

/**
 * 运行轨迹工作台（对齐 Nomi 的 TraceWorkbench）：
 * KPI 条 + 7 个视图 + 搜索与过滤 + 左主画布 / 右检查器。
 * 网关请求、子进程收发、模型分析保留视图与空态——Zen 没有这些数据源。
 */
const props = withDefaults(defineProps<{ active?: boolean }>(), { active: true });

const { t, locale } = useI18n();
const chatStore = useChatStore();
const rightPanel = useRightPanelStore();
const { messages } = storeToRefs(chatStore);
const discussions = ref<DiscussionSummary[]>([]);
let discussionUnsub: (() => void) | undefined;
async function loadDiscussions() {
  const sessionId = chatStore.sessionId;
  discussions.value = [];
  if (!sessionId) return;
  try {
    const next = await window.vela?.discussions?.list(sessionId);
    if (chatStore.sessionId === sessionId) discussions.value = next ?? [];
  } catch { /* Trace remains available if discussion history cannot be loaded. */ }
}
watch(() => chatStore.sessionId, loadDiscussions, { immediate: true });
onMounted(() => {
  discussionUnsub = window.vela?.discussions?.onUpdated?.(item => {
    if (item.sessionId !== chatStore.sessionId) return;
    discussions.value = [...discussions.value.filter(entry => entry.id !== item.id), item];
  });
});
onUnmounted(() => discussionUnsub?.());

type TraceView = "graph" | "timeline" | "thinking" | "discussion" | "models" | "requests" | "process" | "raw";

const layoutStore = useLayoutStore();

const view = ref<TraceView>("graph");
watch(() => rightPanel.discussionTarget, target => {
  if (target && target.sessionId === chatStore.sessionId) view.value = "discussion";
}, { immediate: true });
/** 输入框里的即时值 */
const searchQuery = ref("");
/** 真正参与过滤 / 高亮的查询：输入防抖 150ms，长轨迹上少跑几轮全量过滤与重绘 */
const appliedQuery = ref("");
let queryTimer: ReturnType<typeof setTimeout> | undefined;
const kindFilter = ref<TraceKindFilter>("all");
const selectedId = ref<string | null>(null);
const inspectorOpen = ref(true);
const matchCursor = ref(0);
const focusState = ref<{ id: string | null; nonce: number }>({ id: null, nonce: 0 });

/** locale 变化时重建：节点标题与泳道名来自 i18n */
const doc = computed(() => {
  void locale.value;
  return buildTraceDocument(messages.value);
});

/**
 * Agent 分组：全部 / 主 Agent / 每个真实执行过的子 Agent（专家）实例。
 * 归属只认真实 id（spawnAgent 结果 id + Agents 面板节点），缺归属的旧轨迹不建组。
 */
const agentsStore = useAgentsStore();
const { nodes: agentNodes } = storeToRefs(agentsStore);

const groupsResult = computed(() => buildTraceGroups({ doc: doc.value, agents: agentNodes.value }));

const activeGroupId = ref<string>(ALL_GROUP_ID);

/** 选中的分组决定整个视图（KPI / 筛选 / 图 / 时间线 / 检查器）看哪份轨迹 */
const scopedDoc = computed(
  () => groupsResult.value.docsByGroup[activeGroupId.value] ?? groupsResult.value.mainDoc,
);

const filterResult = computed(() =>
  filterTraceDocument(scopedDoc.value, { query: appliedQuery.value, kind: kindFilter.value }),
);

/** 分组变了（切换 / 实例消失）：清掉不属于当前分组的选中项与匹配游标 */
watch(
  () => groupsResult.value.groups.map((group) => group.id).join("|"),
  () => {
    if (!groupsResult.value.docsByGroup[activeGroupId.value]) {
      activeGroupId.value = ALL_GROUP_ID;
    }
    matchCursor.value = 0;
    if (selectedId.value && !scopedDoc.value.nodesById[selectedId.value]) {
      selectedId.value = null;
    }
  },
);

function selectGroup(id: string) {
  if (id === activeGroupId.value) {
    return;
  }
  activeGroupId.value = id;
  matchCursor.value = 0;
  selectedId.value = null;
}

/**
 * 宽屏查看：轨迹图按轮次横排，需要足够宽度才排得出多列。
 * 打开时临时收起中央区的会话信息列，把右侧面板拉到当前可用的最宽；
 * 退出时恢复之前的宽度和信息列。
 */
const wide = ref(false);

function toggleWide() {
  wide.value = !wide.value;
  if (wide.value) layoutStore.enterTraceFocus();
  else layoutStore.exitTraceFocus();
}

onBeforeUnmount(() => {
  if (wide.value) layoutStore.exitTraceFocus();
});

const splitActive = computed(
  () => view.value === "graph" || view.value === "timeline" || view.value === "thinking",
);

const tabs = computed<Array<{ value: TraceView; label: string }>>(() => [
  { value: "graph", label: t("trace.tabGraph") },
  { value: "timeline", label: t("trace.tabTimeline") },
  { value: "thinking", label: t("trace.tabThinking") },
  ...(discussions.value.length ? [{ value: "discussion" as TraceView, label: t("chat.teamBoard.title") }] : []),
  { value: "models", label: t("trace.tabModels") },
  { value: "requests", label: t("trace.tabRequests") },
  { value: "process", label: t("trace.tabProcess") },
  { value: "raw", label: t("trace.tabRaw") },
]);

const chips = computed(() => {
  const stats = scopedDoc.value.stats;
  return [
    { value: "all" as TraceKindFilter, label: t("trace.filterAll"), count: undefined, danger: false },
    {
      value: "thinking" as TraceKindFilter,
      label: t("trace.legendThinking"),
      count: stats.thinkingCount,
      danger: false,
    },
    { value: "tool" as TraceKindFilter, label: t("trace.legendTool"), count: stats.toolCount, danger: false },
    ...(stats.failedCount > 0
      ? [
          {
            value: "error" as TraceKindFilter,
            label: t("trace.filterErrors"),
            count: stats.failedCount,
            danger: true,
          },
        ]
      : []),
    ...(stats.slowCount > 0
      ? [
          {
            value: "slow" as TraceKindFilter,
            label: t("trace.filterSlow"),
            count: stats.slowCount,
            danger: false,
          },
        ]
      : []),
  ];
});

const startLabel = computed(() =>
  scopedDoc.value.from ? new Date(scopedDoc.value.from).toLocaleTimeString() : "",
);

function select(id: string | null) {
  selectedId.value = id;
  if (id) {
    inspectorOpen.value = true;
  }
}

function applyFilterReset(nextQuery: string, nextKind: TraceKindFilter) {
  const result = filterTraceDocument(scopedDoc.value, { query: nextQuery, kind: nextKind });
  matchCursor.value = 0;
  if (result.active && result.orderedMatches.length > 0) {
    const first = result.orderedMatches[0] ?? null;
    select(first);
    focusState.value = { id: first, nonce: focusState.value.nonce + 1 };
  }
}

function applyQueryNow(next: string) {
  clearTimeout(queryTimer);
  queryTimer = undefined;
  appliedQuery.value = next;
  applyFilterReset(next, kindFilter.value);
}

function updateQuery(next: string) {
  searchQuery.value = next;
  if (!next) {
    // 清空要立刻生效，不然匹配数会短暂停在旧值
    applyQueryNow("");
    return;
  }
  clearTimeout(queryTimer);
  queryTimer = setTimeout(() => applyQueryNow(next), 150);
}

function updateKind(next: TraceKindFilter) {
  kindFilter.value = next;
  applyQueryNow(searchQuery.value);
}

function jumpMatch(dir: -1 | 1) {
  const list = filterResult.value.orderedMatches;
  if (!list.length) {
    return;
  }
  const next = (matchCursor.value + dir + list.length) % list.length;
  const id = list[next] ?? null;
  matchCursor.value = next;
  select(id);
  focusState.value = { id, nonce: focusState.value.nonce + 1 };
}

function stepSelection(dir: -1 | 1) {
  const pool = filterResult.value.active
    ? filterResult.value.orderedMatches
    : scopedDoc.value.orderedNodeIds;
  if (!pool.length) {
    return;
  }
  const current = selectedId.value ? pool.indexOf(selectedId.value) : -1;
  const nextIndex = current < 0 ? 0 : (current + dir + pool.length) % pool.length;
  const next = pool[nextIndex] ?? null;
  select(next);
  focusState.value = { id: next, nonce: focusState.value.nonce + 1 };
}

function locateInGraph(id: string) {
  view.value = "graph";
  select(id);
  focusState.value = { id, nonce: focusState.value.nonce + 1 };
}

function quickSearch(term: string) {
  searchQuery.value = term;
  kindFilter.value = "all";
  applyQueryNow(term);
}

function onSearchKeydown(event: KeyboardEvent) {
  if (event.key === "Enter") {
    event.preventDefault();
    // 防抖还没落地就要跳转：先按当前输入内容生效，再跳，免得跳到上一轮的结果
    if (queryTimer !== undefined) {
      applyQueryNow(searchQuery.value);
    }
    jumpMatch(event.shiftKey ? -1 : 1);
    return;
  }
  if (event.key === "Escape" && searchQuery.value) {
    event.stopPropagation();
    updateQuery("");
  }
}
</script>

<template>
  <section v-show="props.active" class="trace-wb" :aria-label="t('trace.panelTitle')">
    <div class="kpi-strip">
      <Tag size="compact" variant="outline" class="scope-badge">{{ t("trace.scopeSession") }}</Tag>
      <span v-if="startLabel" class="kpi-item">
        <span class="kpi-label">{{ t("trace.start") }}</span>
        <span class="kpi-value">{{ startLabel }}</span>
      </span>
      <span class="kpi-item">
        <span class="kpi-label">{{ t("trace.elapsed") }}</span>
        <span class="kpi-value">{{ formatDuration(scopedDoc.to - scopedDoc.from) || "0ms" }}</span>
      </span>
      <span class="kpi-item">
        <span class="kpi-label">{{ t("trace.turns") }}</span>
        <span class="kpi-value">{{ scopedDoc.stats.turns }}</span>
      </span>
      <span class="kpi-item">
        <span class="kpi-label">{{ t("trace.thinkingCount") }}</span>
        <span class="kpi-value">{{ scopedDoc.stats.thinkingCount }}</span>
      </span>
      <span class="kpi-item">
        <span class="kpi-label">{{ t("trace.toolCalls") }}</span>
        <span class="kpi-value">{{ scopedDoc.stats.toolCount }}</span>
      </span>
      <span v-if="scopedDoc.stats.failedCount > 0" class="kpi-item" data-danger="true">
        <span class="kpi-label">{{ t("trace.failedCalls") }}</span>
        <span class="kpi-value">{{ scopedDoc.stats.failedCount }}</span>
      </span>
      <span v-if="scopedDoc.stats.inputTokens > 0" class="kpi-item">
        <span class="kpi-label">{{ t("trace.tokens") }}</span>
        <span class="kpi-value">
          {{ formatTokens(scopedDoc.stats.inputTokens) }} /
          {{ formatTokens(scopedDoc.stats.outputTokens) }}
        </span>
      </span>
    </div>

    <div v-if="discussions.length" class="discussion-trace" data-testid="trace-discussions">
      <span class="discussion-trace-label">{{ t('chat.teamBoard.title') }}</span>
      <Button variant="bare" v-for="item in discussions" :key="item.id" type="button" class="discussion-trace-link" :title="item.topic" :class="{ 'discussion-trace-selected': rightPanel.discussionTarget?.discussionId === item.id }" :data-discussion-id="item.id" @click="rightPanel.openDiscussion({ sessionId: item.sessionId, discussionId: item.id })">
        {{ item.topic }} · {{ t('chat.teamBoard.roundProgress', { done: item.completedRounds, total: item.rounds }) }}
      </Button>
    </div>

    <div class="nav-bar">
      <Tabs v-model="view" class="min-w-0 flex-1">
        <TabsList class="nav-tabs max-w-full">
          <TabsTrigger v-for="tab in tabs" :key="tab.value" :value="tab.value">
            {{ tab.label }}
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <Button
        v-if="splitActive"
        :variant="inspectorOpen ? 'secondary' : 'ghost'"
        size="icon-sm"
        :aria-label="t('trace.toggleInspector')"
        :title="t('trace.toggleInspector')"
        :aria-pressed="inspectorOpen"
        @click="inspectorOpen = !inspectorOpen"
      >
        <SidebarRight />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        :aria-label="wide ? t('trace.graphWideExit') : t('trace.graphWide')"
        :aria-pressed="wide"
        :title="wide ? t('trace.graphWideExit') : t('trace.graphWide')"
        @click="toggleWide"
      >
        <component :is="wide ? Minimize : Maximize" />
      </Button>
    </div>

    <TraceAgentGroups
      :groups="groupsResult.groups"
      :active-id="activeGroupId"
      @select="selectGroup"
    />

    <div v-if="splitActive" class="filter-bar">
      <div class="search-box">
        <SearchIcon :size="14" class="search-icon" aria-hidden="true" />
        <Input
          :model-value="searchQuery"
          variant="ghost"
          class="search-input"
          :placeholder="t('trace.searchPlaceholder')"
          :aria-label="t('trace.searchPlaceholder')"
          @update:model-value="updateQuery(String($event))"
          @keydown="onSearchKeydown"
        />
        <template v-if="searchQuery">
          <span class="match-count">
            {{
              filterResult.orderedMatches.length > 0
                ? t("trace.matchCount", {
                    index: matchCursor + 1,
                    total: filterResult.orderedMatches.length,
                  })
                : t("trace.noMatch")
            }}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            :aria-label="t('trace.prevMatch')"
            :disabled="!filterResult.orderedMatches.length"
            @click="jumpMatch(-1)"
          >
            <ChevronUp />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            :aria-label="t('trace.nextMatch')"
            :disabled="!filterResult.orderedMatches.length"
            @click="jumpMatch(1)"
          >
            <ChevronDown />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            :aria-label="t('trace.clearSearch')"
            @click="updateQuery('')"
          >
            <X />
          </Button>
        </template>
      </div>

      <div class="chip-row">
        <Button
          v-for="chip in chips"
          :key="chip.value"
          variant="ghost"
          size="xs"
          class="filter-chip"
          :data-danger="chip.danger || undefined"
          :aria-pressed="kindFilter === chip.value"
          @click="updateKind(chip.value)"
        >
          <span>{{ chip.label }}</span>
          <Tag v-if="chip.count !== undefined" size="compact" variant="ghost" class="bg-transparent px-1 font-[family-name:var(--font-mono)] tabular-nums opacity-70">{{ chip.count }}</Tag>
        </Button>
      </div>
    </div>

    <div class="workspace" :data-split="splitActive && inspectorOpen ? 'true' : undefined">
      <div class="main-pane">
        <TraceGraph
          v-if="view === 'graph'"
          :doc="scopedDoc"
          :filter="filterResult"
          :search-query="appliedQuery"
          :selected-id="selectedId"
          :focus-node-id="focusState.id"
          :focus-nonce="focusState.nonce"
          @select="select"
        />
        <TraceTimeline
          v-else-if="view === 'timeline'"
          :doc="scopedDoc"
          :filter="filterResult"
          :search-query="appliedQuery"
          :selected-id="selectedId"
          :inspector-open="inspectorOpen"
          @select="select"
        />
        <TraceThinkingView
          v-else-if="view === 'thinking'"
          :doc="scopedDoc"
          :filter="filterResult"
          :search-query="appliedQuery"
          :selected-id="selectedId"
          @select="select"
          @locate="locateInGraph"
        />
        <div v-else-if="view === 'discussion'" class="discussion-trace-view" data-testid="trace-discussion-view">
          <div v-for="item in discussions" :key="item.id" class="discussion-trace-group" :data-discussion-id="item.id">
            <p class="m-0 text-[12px] font-semibold text-[var(--color-txt)]">{{ item.topic }}</p>
            <p class="m-0 text-[10px] text-[var(--color-dim)]">{{ t('chat.teamBoard.roundProgress', { done: item.completedRounds, total: item.rounds }) }}</p>
            <div class="mt-2 grid gap-1">
              <Button variant="bare" v-for="round in item.rounds" :key="round" type="button" class="discussion-trace-step" :data-round="round" @click="rightPanel.openDiscussion({ sessionId: item.sessionId, discussionId: item.id, round })">
                <span>{{ t('chat.teamBoard.roundLabel', { round }) }}</span>
                <span class="min-w-0 flex-1 truncate text-left text-[var(--color-mut)]">{{ item.roundSummaries?.find(entry => entry.round === round)?.summary || t(round <= item.completedRounds ? 'chat.teamBoard.roundFinished' : 'chat.teamBoard.awaitingRound') }}</span>
              </Button>
            </div>
          </div>
        </div>
        <div v-else-if="view === 'models'" class="empty-view">
          <p class="empty-title">{{ t("trace.emptyModels") }}</p>
          <p class="empty-hint">{{ t("trace.emptyModelsHint") }}</p>
        </div>
        <div v-else-if="view === 'requests'" class="empty-view">
          <p class="empty-title">{{ t("trace.emptyRequests") }}</p>
          <p class="empty-hint">{{ t("trace.emptyRequestsHint") }}</p>
        </div>
        <div v-else-if="view === 'process'" class="empty-view">
          <p class="empty-title">{{ t("trace.emptyProcess") }}</p>
          <p class="empty-hint">{{ t("trace.emptyProcessHint") }}</p>
        </div>
        <TraceRawView v-else :messages="messages" />
      </div>

      <TraceInspector
        v-if="splitActive && inspectorOpen"
        :doc="scopedDoc"
        :selected-id="selectedId"
        @select="select"
        @step="stepSelection"
        @locate="locateInGraph"
        @quick-search="quickSearch"
        @close="inspectorOpen = false"
      />
    </div>
  </section>
</template>

<style scoped>
.discussion-trace { display:flex; align-items:center; gap:6px; min-width:0; overflow-x:auto; padding:6px 10px; border-bottom:1px solid var(--color-line); }
.discussion-trace-label { flex:none; color:var(--color-dim); font-size:var(--font-size-xs); }
.discussion-trace-link { flex:none; max-width:230px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; border:1px solid var(--color-line); border-radius:var(--radius-sm); background:var(--color-code-bg); padding:4px 7px; color:var(--color-mut); font-size:var(--font-size-xs); cursor:pointer; }
.discussion-trace-link:hover,.discussion-trace-selected { border-color:var(--color-accent); color:var(--color-accent); }
.discussion-trace-view { display:flex; flex:1; min-height:0; flex-direction:column; gap:10px; overflow-y:auto; padding:12px; }
.discussion-trace-group { border:1px solid var(--color-line); border-radius:var(--radius-sm); background:var(--color-set-card); padding:12px; }
.discussion-trace-step { display:flex; align-items:center; gap:8px; min-height:30px; border:0; border-radius:var(--radius-sm); background:transparent; padding:4px 7px; color:var(--color-accent); font-size:11px; cursor:pointer; }
.discussion-trace-step:hover,.discussion-trace-step:focus-visible { background:var(--color-chip-bg); outline:none; }
.trace-wb {
  display: flex;
  min-height: 0;
  height: 100%;
  flex: 1 1 0;
  flex-direction: column;
  gap: 8px;
  overflow: hidden;
  container-type: inline-size;
  container-name: trace-wb;
}

.kpi-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  padding: 8px 4px;
  border-bottom: 1px solid var(--color-line);
  font-size: var(--font-size-xs);
}

.kpi-item {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
}

.kpi-label {
  color: var(--color-dim);
}

.kpi-value {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  color: var(--color-txt-strong);
}

.kpi-item[data-danger="true"] .kpi-value {
  color: var(--agent-danger);
}

.nav-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.nav-tabs {
  overflow-x: auto;
  scrollbar-width: thin;
}

.filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.search-box {
  display: inline-flex;
  min-width: 0;
  max-width: 440px;
  flex: 1 1 240px;
  align-items: center;
  gap: 6px;
  height: var(--control-h-sm);
  padding: 0 6px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-sm);
  background: var(--color-input-bg);
}

.search-box:focus-within {
  border-color: var(--color-accent);
}

.search-icon {
  flex: none;
  color: var(--color-dim);
}

.search-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  font-size: 12px;
}

.match-count {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--color-mut);
  white-space: nowrap;
}

.chip-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.filter-chip {
  gap: 4px;
  height: var(--control-h-sm);
  padding: 0 8px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-shell);
  background: var(--color-sunken);
  color: var(--color-mut);
  font-size: 11px;
  font-weight: 400;
}

.filter-chip[aria-pressed="true"] {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  color: var(--color-txt-strong);
}

.filter-chip[data-danger="true"][aria-pressed="true"] {
  border-color: var(--agent-danger);
  background: color-mix(in srgb, var(--agent-danger) 14%, transparent);
  color: var(--agent-danger);
}

.workspace {
  display: flex;
  min-height: 0;
  flex: 1;
  gap: 12px;
  overflow: hidden;
}

.main-pane {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-raise);
}

.empty-view {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px;
  text-align: center;
}

.empty-title {
  margin: 0;
  font-size: 13px;
  color: var(--color-txt);
}

.empty-hint {
  margin: 0;
  max-width: 420px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-dim);
}

@container trace-wb (max-width: 640px) {
  .workspace {
    flex-direction: column;
  }
}

/* 小面板中的所有视图、筛选与详情开关均可达，保留主要区域给轨迹。 */
@container trace-wb (max-width: 440px) {
  .kpi-strip, .chip-row {
    flex-wrap: nowrap;
    overflow-x: auto;
    scrollbar-width: thin;
  }
  .kpi-item { flex: none; }
  .filter-bar { gap: 4px; }
  .chip-row { max-width: 100%; }
  .nav-bar { gap: 4px; }
  .workspace { gap: 6px; }
}
</style>
