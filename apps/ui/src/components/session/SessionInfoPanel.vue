<script setup lang="ts">
import { IconRoute as RouteIcon, IconChevronRight } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import AgentsSection from "@/components/session/AgentsSection.vue";
import EnvInfoSection from "@/components/session/EnvInfoSection.vue";
import ReferencesSection from "@/components/session/ReferencesSection.vue";
import SessionChangesSection from "@/components/session/SessionChangesSection.vue";
import ServicesSection from "@/components/session/ServicesSection.vue";
import TaskListSection from "@/components/session/TaskListSection.vue";
import TeamDiscussionSection from "@/components/session/TeamDiscussionSection.vue";
import { countSessionTrace } from "@/lib/trace/document";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";
import { useLayoutStore } from "@/stores/layout";

withDefaults(
  defineProps<{
    embedded?: boolean;
  }>(),
  {
    embedded: false,
  },
);

const { t } = useI18n();
const chatStore = useChatStore();
const rightPanel = useRightPanelStore();
const { messages } = storeToRefs(chatStore);

/** 入口行：轮次数 · 工具调用数（与 Nomi 的「运行轨迹 N 轮 · M 工具」同构） */
const traceCount = computed(() => countSessionTrace(messages.value));

function openTrace() {
  rightPanel.ensureTab("trace");
  useLayoutStore().infoOpen = false;
}
</script>

<template>
  <aside
    class="docked-rail flex min-w-0 flex-col overflow-hidden"
    :class="embedded ? 'is-embedded' : 'h-full'"
    :aria-label="t('shell.sessionInfo')"
    data-select-text
  >
    <div class="rail-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      <!-- 1. 更改与运行轨迹 (同一 rail-section) -->
      <section class="rail-section">
        <SessionChangesSection />
        <div class="trace-link" data-environment-section="trace" @click="openTrace">
          <div class="sec-head-left flex items-center gap-[7px]">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="#96a0af" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 4.5h5.5a2.5 2.5 0 0 1 0 5H6a2.5 2.5 0 0 0 0 5h7"/>
            </svg>
            <span style="font-size:12px;color:var(--text-secondary, #96a0af);">{{ t("trace.sessionTraceRow") }}</span>
          </div>
          <div class="trace-right tabular flex items-center gap-1 font-[family-name:var(--font-mono)] text-[11.5px] text-[#96a0af]">
            <span>{{ t("trace.sessionTraceSummary", { turns: traceCount.turns, tools: traceCount.tools }) }}</span>
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="m6 4 4 4-4 4"/></svg>
          </div>
        </div>
      </section>

      <!-- 2. 任务清单 -->
      <section class="rail-section">
        <TaskListSection />
      </section>

      <!-- 3. 参考 (扁平化列表) -->
      <section class="rail-section">
        <ReferencesSection />
      </section>

      <!-- 4. 后台进程 (去重降噪，状态分级) -->
      <section class="rail-section">
        <ServicesSection />
      </section>

      <section class="rail-section">
        <AgentsSection />
      </section>

      <!-- 5. 团队讨论 -->
      <section class="rail-section" style="border-bottom:none;">
        <TeamDiscussionSection />
      </section>
    </div>

    <!-- Pinned Bottom Utility Bar -->
    <EnvInfoSection />
  </aside>
</template>

<style scoped>
/* 1:1 对齐 vela.html 的 CSS 变量与结构 */
.docked-rail {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg-rail, #14171d);
  color: var(--text-primary, #e6eaf0);
  font-family: var(--font-sans);
  font-size: 12.5px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}

.docked-rail.is-embedded {
  max-height: min(720px, var(--reka-popover-content-available-height, 80vh));
}

.rail-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

/* 细滚动条 */
.rail-scroll::-webkit-scrollbar { width: 4px; }
.rail-scroll::-webkit-scrollbar-track { background: transparent; }
.rail-scroll::-webkit-scrollbar-thumb {
  background: rgba(150, 160, 175, 0.16);
  border-radius: 99px;
}

/* Clean Hairline-Separated Section */
.rail-section {
  padding: 11px 12px;
  border-bottom: 1px solid var(--border-hair, rgba(255, 255, 255, 0.065));
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* Trace Compact Row */
.trace-link {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px;
  margin: 0 -4px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.12s ease;
}
.trace-link:hover {
  background: var(--bg-hover, rgba(255, 255, 255, 0.045));
}
</style>
