<script setup lang="ts">
import {
  IconPencil as Pencil,
  IconPlayerStop as Stop,
  IconPlus as Plus,
  IconRobot as Bot,
  IconRotate as RotateCcw,
  IconTerminal2 as SquareTerminal,
  IconTrash as Trash,
  IconUsersGroup as UsersGroup,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import DiscussionSection from "@/components/session/DiscussionSection.vue";
import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import TeamEditorDialog from "@/components/session/TeamEditorDialog.vue";
import { Button } from "@/components/ui/button";
import { SUB_AGENT_STATUS_META, subAgentControlMessage, useAgentsStore } from "@/stores/agents";
import { useExpertsStore } from "@/stores/experts";
import { useRightPanelStore } from "@/stores/right-panel";
import { useTeamsStore } from "@/stores/teams";

import type { AgentNode } from "@/stores/agents";
import type { ExpertTeam, SubAgentStatus } from "@zen/shared";

/**
 * 会话信息悬浮窗「子 Agent」节：主 Agent 派发的子 Agent 全量罗列。
 * 点击一行在右栏 Agents 面板展示该 Agent 的消息（任务 / 日志 / 结果）。
 *
 * 同文件另起「团队」节：专家团队只定义分工，派活仍由主 Agent 走子 Agent 工具，
 * 本面板只做配置的增删改，不触发执行、不扩大权限。
 */
const agentsStore = useAgentsStore();
const expertsStore = useExpertsStore();
const teamsStore = useTeamsStore();
const rightPanel = useRightPanelStore();
const { t } = useI18n();
const { nodes } = storeToRefs(agentsStore);
const { teams, loading: teamsLoading, error: teamsError } = storeToRefs(teamsStore);
const open = ref(true);
const teamsOpen = ref(true);

const editorOpen = ref(false);
const editingTeam = ref<ExpertTeam | null>(null);
const deleteTarget = ref<ExpertTeam | null>(null);
const deleting = ref(false);
const actionError = ref("");

onMounted(() => {
  void teamsStore.load();
  // 成员展示需要专家名：与设置页同一数据源（已加载则直接复用）
  void expertsStore.load();
});

function meta(status: SubAgentStatus) {
  return SUB_AGENT_STATUS_META[status] ?? SUB_AGENT_STATUS_META.queued;
}

function openMessages(node: AgentNode) {
  agentsStore.select(node.id);
  rightPanel.ensureTab("agents");
}

/** 运行中可取消、失败/取消可重试：判定与互斥都放在 store，两个面板共用 */
const { canCancel, canRetry } = agentsStore;
/** 取消 / 重试被拒的可见原因（不静默）：显示在子 Agent 节顶部 */
const controlError = ref("");

/** 取消中：入口禁用，不重复下发 */
function isCancelling(node: AgentNode): boolean {
  return agentsStore.cancelStateOf(node)?.phase === "cancelling";
}

/** 清理失败：显示真实原因而不是成功样式 */
function cancelFailed(node: AgentNode): string {
  const state = agentsStore.cancelStateOf(node);
  return state?.phase === "cleanup_failed" ? subAgentControlMessage(state) : "";
}

async function onCancel(node: AgentNode) {
  controlError.value = "";
  const result = await agentsStore.cancel(node);
  if (!result.ok) {
    controlError.value = subAgentControlMessage(result);
  }
}

async function onRetry(node: AgentNode) {
  controlError.value = "";
  const result = await agentsStore.retry(node);
  if (!result.ok) {
    controlError.value = subAgentControlMessage(result);
  }
}

/** 独占资源 → 中文标签（busyResource 展示用） */
const BUSY_RESOURCE_LABELS: Record<"write" | "terminal" | "browser", () => string> = {
  write: () => t("shell.resourceWrite"),
  terminal: () => t("shell.resourceTerminal"),
  browser: () => t("shell.resourceBrowser"),
};

/** 状态行补充信息：尝试次数 / 独占资源 / 等待回答 */
function extraLine(node: AgentNode): string {
  const parts: string[] = [];
  if (node.status === "waiting_user" || node.waitingUser) {
    parts.push(t("shell.waitingUserAnswer"));
  }
  if (node.maxAttempts > 1) {
    parts.push(t("shell.attemptOf", { current: node.attempts, total: node.maxAttempts }));
  }
  if (node.busyResource) {
    parts.push(t("shell.occupiedResource", { resource: BUSY_RESOURCE_LABELS[node.busyResource]() }));
  }
  return parts.join(" · ");
}

/** 成员名列表（专家被删除时回退展示 id，与主进程读取侧过滤行为一致） */
function memberNames(team: ExpertTeam): string {
  return team.memberIds
    .map((id) => expertsStore.byId.get(id)?.name ?? id)
    .join(" · ");
}

function openCreate() {
  editingTeam.value = null;
  actionError.value = "";
  editorOpen.value = true;
}

function openEdit(team: ExpertTeam) {
  editingTeam.value = team;
  actionError.value = "";
  editorOpen.value = true;
}

/** 保存后强制重读：主进程会按现存专家过滤失效引用，列表以磁盘为准 */
function onSaved() {
  void teamsStore.load(true);
}

async function confirmDelete() {
  const target = deleteTarget.value;
  if (!target || deleting.value) {
    return;
  }
  deleting.value = true;
  actionError.value = "";
  try {
    await teamsStore.remove(target.id);
    deleteTarget.value = null;
  } catch (err) {
    actionError.value = t("shell.teamDeleteFailed", {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    deleting.value = false;
  }
}
</script>

<template>
  <!-- 无子 Agent 时整节隐藏（含空态文案），不再占一节位置 -->
  <section v-if="nodes.length" class="flex flex-col">
    <SessionSectionHead
      :icon="Bot"
      :title="t('shell.subAgents')"
      :open="open"
      :count="`${nodes.filter((item) => item.status === 'running' || item.status === 'waiting_user').length}/${nodes.length}`"
      @toggle="open = !open"
    />

    <div v-if="open" class="mt-1 flex flex-col gap-1">
      <p
        v-if="controlError"
        class="m-0 break-words px-1 text-[11px] text-[var(--color-err)]"
        role="alert"
      >
        {{ controlError }}
      </p>
      <Button
        v-for="node in nodes"
        :key="node.id"
        variant="ghost"
        class="h-auto min-h-7 w-full justify-start gap-2 rounded-[var(--radius-sm)] px-1 py-1 text-left font-normal hover:bg-[var(--color-menu-hover)]"
        :title="t('shell.agentTaskTitle', { task: node.task })"
        @click="openMessages(node)"
      >
        <component
          :is="meta(node.status).icon"
          class="size-3.5 flex-none"
          :class="[
            meta(node.status).cls,
            node.status === 'running' ? 'animate-spin' : '',
          ]"
          aria-hidden="true"
        />
        <span class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-txt)]">
          {{ node.name }}
        </span>
        <span
          v-if="node.expert"
          class="flex min-w-0 max-w-[40%] flex-none items-center gap-1 truncate rounded-full bg-[var(--color-chip-bg)] px-1.5 text-[10px] text-[var(--color-mut)]"
          :title="node.expert.model ? t('shell.agentExpertWithModel', { expert: node.expert.name, model: node.expert.model }) : t('shell.agentExpertTitle', { expert: node.expert.name })"
        >
          {{ node.expert.name }}
          <template v-if="node.expert.model"> · {{ node.expert.model }}</template>
        </span>
        <span v-if="extraLine(node)" class="flex-none text-[10px] text-[var(--color-dim)]">
          {{ extraLine(node) }}
        </span>
        <span class="flex-none text-[10px] text-[var(--color-mut)]">
          {{ meta(node.status).label }}
        </span>
        <SquareTerminal
          v-if="node.busyResource === 'terminal'"
          class="size-3 flex-none text-[var(--color-dim)]"
          aria-hidden="true"
        />
        <span
          v-if="cancelFailed(node)"
          class="max-w-[140px] flex-none truncate text-[10px] text-[var(--color-err)]"
          :title="cancelFailed(node)"
          role="alert"
        >
          {{ cancelFailed(node) }}
        </span>
        <span
          v-if="canCancel(node)"
          role="button"
          :tabindex="isCancelling(node) ? -1 : 0"
          :aria-disabled="isCancelling(node)"
          class="flex-none rounded-[var(--radius-sm)] p-0.5"
          :class="
            isCancelling(node)
              ? 'cursor-not-allowed text-[var(--color-dim)] opacity-50'
              : 'text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]'
          "
          :title="isCancelling(node) ? t('app.agents.cancelling') : t('app.agents.cancelAgent')"
          :aria-label="t('app.agents.cancelAgent')"
          @click.stop="!isCancelling(node) && onCancel(node)"
          @keydown.enter.stop="!isCancelling(node) && onCancel(node)"
        >
          <Stop class="size-3" aria-hidden="true" />
        </span>
        <span
          v-if="canRetry(node)"
          role="button"
          tabindex="0"
          class="flex-none rounded-[var(--radius-sm)] p-0.5 text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]"
          :title="t('common.retry')"
          :aria-label="t('shell.retryAgent')"
          @click.stop="onRetry(node)"
          @keydown.enter.stop="onRetry(node)"
        >
          <RotateCcw class="size-3" aria-hidden="true" />
        </span>
      </Button>
    </div>
  </section>

  <!-- 团队节常驻：没有团队时给空态与创建入口 -->
  <section class="flex flex-col">
    <SessionSectionHead
      :icon="UsersGroup"
      :title="t('shell.teams')"
      :open="teamsOpen"
      :count="teams.length ? String(teams.length) : undefined"
      @toggle="teamsOpen = !teamsOpen"
    />

    <div v-if="teamsOpen" class="mt-1 flex flex-col gap-1">
      <p class="m-0 px-1 text-[11px] leading-snug break-words text-[var(--color-dim)]">
        {{ t("shell.teamsHint") }}
      </p>

      <p v-if="teamsError" class="m-0 break-words px-1 text-[11px] text-[var(--color-err)]" role="alert">
        {{ teamsError }}
      </p>
      <p v-if="actionError" class="m-0 break-words px-1 text-[11px] text-[var(--color-err)]" role="alert">
        {{ actionError }}
      </p>

      <p v-if="!teams.length && !teamsLoading" class="m-0 px-1 text-[12px] text-[var(--color-mut)]">
        {{ t("shell.teamsEmpty") }}
      </p>

      <div
        v-for="team in teams"
        :key="team.id"
        class="flex items-start gap-2 rounded-[var(--radius-sm)] px-1 py-1 hover:bg-[var(--color-menu-hover)]"
      >
        <UsersGroup class="mt-0.5 size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
        <div class="flex min-w-0 flex-1 flex-col gap-0.5">
          <div class="flex min-w-0 items-center gap-1.5">
            <span
              class="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--color-txt)]"
              :title="team.name"
            >
              {{ team.name }}
            </span>
            <span
              class="flex-none rounded-full bg-[var(--color-chip-bg)] px-1.5 text-[10px] text-[var(--color-mut)]"
            >
              {{ t("shell.teamMemberCount", { n: team.memberIds.length }) }}
            </span>
          </div>
          <span
            class="truncate text-[11px] text-[var(--color-mut)]"
            :title="memberNames(team)"
          >
            {{ memberNames(team) }}
          </span>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          class="shrink-0 text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]"
          :aria-label="t('shell.teamEdit', { name: team.name })"
          @click="openEdit(team)"
        >
          <Pencil class="size-3.5" aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          class="shrink-0 text-[var(--color-mut)] hover:text-[var(--color-danger-fg)]"
          :aria-label="t('shell.teamDelete', { name: team.name })"
          @click="deleteTarget = team"
        >
          <Trash class="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      <Button
        variant="ghost"
        size="sm"
        class="h-7 justify-start gap-1.5 self-start px-1 text-[12px] font-normal text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]"
        data-testid="team-create"
        @click="openCreate"
      >
        <Plus class="size-3.5" aria-hidden="true" />
        {{ t("shell.teamCreate") }}
      </Button>
    </div>

    <TeamEditorDialog
      :open="editorOpen"
      :team="editingTeam"
      @update:open="editorOpen = $event"
      @saved="onSaved"
    />

    <ConfirmDialog
      :open="Boolean(deleteTarget)"
      :title="t('shell.teamDeleteTitle', { name: deleteTarget?.name ?? '' })"
      :description="t('shell.teamDeleteDesc')"
      :confirm-label="t('common.delete')"
      :pending="deleting"
      @update:open="(next: boolean) => !next && (deleteTarget = null)"
      @confirm="confirmDelete"
    />
  </section>

  <!-- 讨论节常驻：多 Agent 群聊只讨论、不执行工具，结论需用户确认后才转任务 -->
  <DiscussionSection :session-id="agentsStore.sessionId" />
</template>
