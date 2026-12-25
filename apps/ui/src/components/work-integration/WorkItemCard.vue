<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { BugIcon, CalendarClockIcon, FileTextIcon, ListTodoIcon, TagIcon } from "@lucide/vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { isUpstreamInactive, upstreamInactiveStatusOf, upstreamStatusOf } from "@/components/work-integration/upstream";
import { useWorkIntegrationStore } from "@/stores/work-integration";

import type { WorkItem } from "@vela/shared";

/**
 * 单条任务卡片：全部 Tab 平铺与状态 Tab 的折叠分区共用一份。
 * 推进 / 选目录 / 删除会把错误提示与二次确认留给页面，其余动作自己调 store。
 */
const props = defineProps<{
  item: WorkItem;
  /** 匹配到的项目开发版本；只作上下文，不用于切分支 */
  devVersion?: string | null;
}>();

const emit = defineEmits<{ advance: []; chooseDir: []; delete: [] }>();

const { t } = useI18n();
const store = useWorkIntegrationStore();

function statusLabel(value: WorkItem["status"]): string {
  return t(`workIntegration.status.${value}`);
}

/** 项目工单徽标：类型（需求 / 缺陷）+ 工单状态 */
interface ProjectBadge {
  key: string;
  kind: "requirement" | "defect" | "task" | "other";
  label: string;
  status: string | null;
  version: string | null;
  typeName: string | null;
}

/**
 * 项目来源的结构化信息只有两处：sourceName（`飞书项目·需求·标题`）与
 * excerpt（`状态：进行中；类型：需求；关联：负责；链接：…`），这里只解析、不新造字段。
 */
function projectBadgesOf(item: WorkItem): ProjectBadge[] {
  const badges = new Map<string, ProjectBadge>();
  const labelOf = (kind: ProjectBadge["kind"], fallback: string): string =>
    kind === "requirement"
      ? t("workIntegration.projectKind.requirement")
      : kind === "defect"
        ? t("workIntegration.projectKind.defect")
        : kind === "task"
          ? t("workIntegration.projectKind.task")
          : fallback;
  // 新数据直接读结构化字段；历史数据仍可从来源摘录读取，但分类不靠猜
  if (item.projectKind) {
    const kind: ProjectBadge["kind"] = item.projectKind;
    const status = item.upstreamStatus ?? null;
    const version = item.upstreamVersion ?? null;
    const typeName = item.projectTypeName ?? null;
    badges.set(`${kind}:${status ?? ""}:${version ?? ""}:${typeName ?? ""}`, {
      key: `${kind}:${status ?? ""}:${version ?? ""}:${typeName ?? ""}`,
      kind,
      label: labelOf(kind, t("workIntegration.projectKind.item")),
      status,
      version,
      typeName,
    });
  }
  for (const source of item.sources) {
    if (source.kind !== "project" || item.projectKind) {
      continue;
    }
    const segments = source.sourceName.split("·");
    const rawKind = segments[0] === "飞书项目" ? (segments[1] ?? "").trim() : "";
    const kind: ProjectBadge["kind"] =
      rawKind === "需求"
        ? "requirement"
        : rawKind === "缺陷"
          ? "defect"
          : rawKind === "任务"
            ? "task"
            : "other";
    if (kind === "other") continue;
    const status = /状态：([^；;]+)/.exec(source.excerpt)?.[1]?.trim() || null;
    const version = /版本：([^；;]+)/.exec(source.excerpt)?.[1]?.trim() || null;
    const key = `${kind}:${status ?? ""}:${version ?? ""}`;
    if (badges.has(key)) continue;
    badges.set(key, { key, kind, label: labelOf(kind, rawKind), status, version, typeName: null });
  }
  return [...badges.values()];
}

const projectBadges = computed(() => projectBadgesOf(props.item));

interface PlanDateInfo {
  label: string;
  day: string;
  at: number;
  state: "overdue" | "today" | "soon" | "upcoming";
}

interface PlanMeta {
  version: string | null;
  dates: PlanDateInfo[];
}

function parseDay(text: string): number | null {
  const match = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
  if (!match) return null;
  const at = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
  return Number.isFinite(at) ? at : null;
}

function dayText(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** 从来源摘录解析计划版本与约定日期，并按当前日期给出到期状态。 */
function planMetaOf(item: WorkItem): PlanMeta {
  let version: string | null = item.planVersion ?? null;
  const rawDates: Array<{ label: string; at: number }> = [];
  if (item.planDates?.length) {
    rawDates.push(...item.planDates.map((entry) => ({ label: entry.label, at: entry.at })));
  } else {
    for (const source of item.sources) {
      if (source.kind !== "project") continue;
      const planVersion = /计划版本：([^；;]+)/.exec(source.excerpt)?.[1]?.trim();
      if (planVersion && !version) version = planVersion;
      const datesText = /约定日期：([^；;]+)/.exec(source.excerpt)?.[1]?.trim();
      if (!datesText) continue;
      for (const part of datesText.split("、")) {
        const [rawLabel, rawDay] = part.includes("=") ? part.split("=", 2) : ["约定日期", part];
        const at = parseDay(rawDay ?? "");
        if (at != null) rawDates.push({ label: (rawLabel ?? "").trim(), at });
      }
    }
  }
  const dates: PlanDateInfo[] = [];
  const today = new Date();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  for (const entry of rawDates) {
    if (dates.some((date) => date.at === entry.at && date.label === entry.label)) continue;
    const diffDays = Math.floor((entry.at - todayStart) / 86_400_000);
    const state: PlanDateInfo["state"] = entry.at < todayStart ? "overdue" : entry.at === todayStart ? "today" : diffDays <= 7 ? "soon" : "upcoming";
    dates.push({ label: entry.label || t("workIntegration.item.planDate"), day: dayText(entry.at), at: entry.at, state });
  }
  dates.sort((a, b) => a.at - b.at);
  return { version, dates };
}

const planMeta = computed(() => planMetaOf(props.item));
const planUrgency = computed<PlanDateInfo["state"] | null>(() => {
  const states = planMeta.value.dates.map((entry) => entry.state);
  if (states.includes("overdue")) return "overdue";
  if (states.includes("today")) return "today";
  if (states.includes("soon")) return "soon";
  return states.length ? "upcoming" : null;
});

function planDateClass(state: PlanDateInfo["state"]): string {
  if (state === "overdue") return "border-transparent bg-[var(--color-danger-bg)] text-[var(--color-danger-fg)]";
  if (state === "today") return "border-transparent bg-[color-mix(in_srgb,var(--color-accent)_14%,transparent)] text-[var(--color-accent)]";
  if (state === "soon") return "border-transparent bg-[color-mix(in_srgb,var(--agent-approval)_16%,transparent)] text-[var(--agent-approval)]";
  return "border-[var(--color-line)] text-[var(--color-mut)]";
}

function planDateStateLabel(state: PlanDateInfo["state"]): string {
  return t(`workIntegration.item.planDateState.${state}`);
}


/** 与分类徽标同一套视觉：描边 + 图标 + 文字，颜色取现有令牌 */
function projectIcon(badge: ProjectBadge) {
  return badge.kind === "defect"
    ? BugIcon
    : badge.kind === "requirement" || badge.kind === "task"
      ? FileTextIcon
      : TagIcon;
}

function projectChipClass(badge: ProjectBadge): string {
  if (badge.kind === "requirement") {
    return "border-[var(--color-line)] text-[var(--color-accent)]";
  }
  if (badge.kind === "defect") {
    return "border-[var(--color-line)] text-[var(--color-accent-2)]";
  }
  if (badge.kind === "task") {
    return "border-[var(--color-line)] text-[var(--color-ok)]";
  }
  return "border-[var(--color-line)] text-[var(--color-mut)]";
}

/**
 * 能推进的分类：代码任务与未分类任务（本机手动推进不因「分类/负责人不明」被拦住，
 * 未分类条目只走计划模式，先出澄清计划）。日常任务只标记完成，不建会话。
 */
const canAdvance = computed(() => props.item.kind !== "daily");

/**
 * 上游（飞书项目工单）状态徽标：读到工单状态才显示。
 * 上游离开允许状态时只用中性 / 警示色区分，不写成「失败」或「已完成」——
 * 上游结束不等于本地验收通过，完成仍由用户确认。
 */
const upstreamStatus = computed(() => upstreamStatusOf(props.item));
const upstreamInactive = computed(() => isUpstreamInactive(props.item));

function upstreamChipClass(): string {
  return upstreamInactive.value
    ? "border-[var(--color-line)] text-[var(--color-accent-2)]"
    : "border-[var(--color-line)] text-[var(--color-mut)]";
}

/** 阻断原因：上游离开允许状态走专门文案，其余原因码文案不变 */
const blockedText = computed(() => {
  const reason = props.item.blockedReason;
  if (!reason) {
    return "";
  }
  const inactiveStatus = upstreamInactiveStatusOf(reason);
  return inactiveStatus
    ? t("workIntegration.upstream.inactiveDetail", { status: inactiveStatus })
    : t(`workIntegration.blocked.${reason}`, reason);
});

</script>

<template>
  <article
    class="rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3"
    :class="{
      'border-[color-mix(in_srgb,var(--color-danger-fg)_42%,var(--color-line))]': planUrgency === 'overdue',
      'border-[color-mix(in_srgb,var(--agent-approval)_42%,var(--color-line))]': planUrgency === 'today' || planUrgency === 'soon',
    }"
    :data-item-id="item.id"
    :data-project-kind="item.projectKind ?? 'unclassified'"
    :data-kind="item.kind ?? 'unclassified'"
    :data-plan-urgency="planUrgency ?? undefined"
  >
    <div class="flex items-start gap-2">
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 items-center gap-1.5">
          <Tag
            v-if="!item.projectKind"
            size="compact"
            variant="secondary"
            data-project-kind-pending
            class="shrink-0 border-[var(--color-line)] text-[var(--color-mut)]"
          >
            <template #icon><TagIcon /></template>
            {{ t("workIntegration.projectKind.unclassified") }}
          </Tag>
          <!-- 项目工单：需求 / 缺陷 + 工单状态，样式与分类徽标同一套 -->
          <Tag
            size="compact"
            variant="secondary"
            v-for="badge in projectBadges"
            :key="badge.key"
            :data-project-kind="badge.kind"
            class="border"
            :class="projectChipClass(badge)"
          >
            <template #icon>
              <component :is="projectIcon(badge)" />
            </template>
            {{ badge.label }}
            <span v-if="badge.typeName" data-project-type-name class="text-[var(--color-mut)]">
              · {{ badge.typeName }}
            </span>
            <span v-if="badge.status" :data-project-item-status="badge.status" class="text-[var(--color-mut)]">
              · {{ badge.status }}
            </span>
            <span v-if="badge.version" data-upstream-version class="text-[var(--color-dim)]">
              · {{ badge.version }}
            </span>
          </Tag>
          <Tag
            v-if="planMeta.version"
            size="compact"
            variant="secondary"
            data-plan-version
            class="shrink-0 border-[var(--color-line)] font-[family-name:var(--font-mono)] text-[var(--color-mut)]"
          >
            {{ t("workIntegration.item.planVersion", { version: planMeta.version }) }}
          </Tag>
          <Tag
            v-for="date in planMeta.dates"
            :key="`${date.label}:${date.day}`"
            size="compact"
            variant="secondary"
            data-plan-date
            :data-plan-date-value="date.day"
            :data-plan-date-state="date.state"
            class="shrink-0 border font-[family-name:var(--font-mono)]"
            :class="planDateClass(date.state)"
            :title="`${date.label} · ${planDateStateLabel(date.state)}`"
          >
            <template #icon><CalendarClockIcon /></template>
            {{ date.label }} · {{ date.day }}
            <span class="ml-1 opacity-80">{{ planDateStateLabel(date.state) }}</span>
          </Tag>
          <p class="truncate text-[13px] font-medium text-[var(--color-txt-strong)]" :title="item.title">
            {{ item.title }}
          </p>
          <!-- 上游状态：读到工单状态才显示；离开允许状态只换颜色，不写成失败/完成 -->
          <Tag
            size="compact"
            variant="secondary"
            v-if="upstreamStatus"
            data-upstream-status
            :data-upstream-value="upstreamStatus"
            :data-upstream-active="upstreamInactive ? 'false' : 'true'"
            class="border"
            :class="upstreamChipClass()"
          >
            {{ t("workIntegration.upstream.badge", { status: upstreamStatus }) }}
          </Tag>
        </div>
        <p class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--color-mut)]">
          <span data-item-owners :title="item.owners?.map((owner) => owner.name).join('、')">
            {{ item.owners?.length ? item.owners.map((owner) => owner.name).join('、') : (item.ownerName || t("workIntegration.blocked.owner_unknown")) }}
          </span>
          <span v-if="item.ownerSelf === true" data-owner-self>{{ t("workIntegration.item.ownerSelf") }}</span>
          <span data-item-due>
            {{ item.dueAt ? new Date(item.dueAt).toLocaleDateString() : t("workIntegration.item.dueNone") }}
          </span>
          <span>{{ item.projectHint || t("workIntegration.item.noProject") }}</span>
          <span>{{ t("workIntegration.item.sources", { n: item.sources.length }) }}</span>
        </p>
        <!-- 待确认要说清具体缺什么，而不是只给一个「待确认」标签 -->
        <p
          v-if="item.confirmReason"
          :data-confirm-reason="item.confirmReason"
          class="mt-1 text-[12px] text-[var(--color-accent-2)]"
        >
          {{ t(`workIntegration.confirmReason.${item.confirmReason}`) }}
        </p>
        <p v-if="item.upstreamUpdatedAt" data-upstream-updated class="mt-1 text-[11px] text-[var(--color-dim)]">
          {{ t("workIntegration.item.upstreamUpdated", { at: new Date(item.upstreamUpdatedAt).toLocaleString() }) }}
        </p>
        <p
          v-if="item.blockedReason"
          :data-blocked-reason="item.blockedReason"
          class="mt-1 text-[12px] text-[var(--color-accent-2)]"
        >
          {{ blockedText }}
        </p>
        <!-- 代码任务才展示目录与版本；日常任务不需要目录 -->
        <p
          v-if="item.workspacePath"
          data-item-workspace
          class="mt-1 truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]"
        >
          {{ item.workspacePath }}
        </p>
        <p v-if="devVersion" data-item-version class="mt-1 text-[11px] text-[var(--color-dim)]">
          {{ t("workIntegration.item.version", { version: devVersion }) }}
        </p>
      </div>
      <Tag size="compact" variant="secondary" class="bg-[var(--color-side-hover)] text-[var(--color-mut)]">
        {{ statusLabel(item.status) }}
      </Tag>
    </div>

    <ul v-if="item.sources.length" class="mt-2 flex flex-col gap-1">
      <li v-for="source in item.sources" :key="source.id" class="text-[12px] text-[var(--color-dim)]">
        <span class="text-[var(--color-mut)]">{{ source.sourceName }}</span>
        <span class="mx-1">·</span>{{ source.excerpt }}
      </li>
    </ul>

    <div class="mt-2 flex flex-wrap items-center gap-2">
      <!-- 代码 / 未分类任务：推进 / 打开执行会话；缺目录的代码任务可补选目录 -->
      <template v-if="canAdvance && item.status !== 'done'">
        <Button size="sm" variant="outline" data-action="advance" @click="emit('advance')">
          {{ t("workIntegration.actions.advance") }}
        </Button>
        <!-- 未分类条目信息不全：推进只会先出澄清计划，不直接执行 -->
        <span v-if="item.kind === null" data-advance-hint class="text-[11px] text-[var(--color-dim)]">
          {{ t("workIntegration.actions.advancePlanHint") }}
        </span>
        <Button
          v-if="item.kind !== 'daily' && !item.workspacePath"
          size="sm"
          variant="ghost"
          data-action="choose-dir"
          @click="emit('chooseDir')"
        >
          {{ t("workIntegration.actions.chooseDir") }}
        </Button>
      </template>
      <!-- 日常任务与待确认任务都只需人工确认完成 -->
      <Button
        v-if="item.status !== 'done'"
        size="sm"
        variant="ghost"
        data-action="done"
        @click="store.setItemStatus(item.id, 'done')"
      >
        {{ t("workIntegration.actions.confirmDone") }}
      </Button>
      <Button
        v-else
        size="sm"
        variant="ghost"
        data-action="reopen"
        @click="store.setItemStatus(item.id, 'todo')"
      >
        {{ t("workIntegration.actions.reopen") }}
      </Button>
      <span class="flex-1" />
      <Button size="sm" variant="ghost" data-action="delete" @click="emit('delete')">
        {{ t("workIntegration.actions.delete") }}
      </Button>
    </div>
  </article>
</template>
