<script setup lang="ts">
import { storeToRefs } from "pinia";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import FeishuLogo from "@/components/brand/FeishuLogo.vue";
import { Button } from "@/components/ui/button";
import { openSessionById } from "@/lib/open-session";
import { useWorkIntegrationStore } from "@/stores/work-integration";

import { WORK_ACCESS_DAY_POLICIES } from "@zen/shared";
import type { WorkAccessDayPolicy, WorkItem, WorkItemStatus, WorkSourceStatus } from "@zen/shared";
import type { WorkRange } from "@/stores/work-integration";

const { t } = useI18n();
const store = useWorkIntegrationStore();
const { status, settings, items, runs, collecting, range, error } = storeToRefs(store);

const tab = ref<"items" | "runs" | "settings">("items");
const advanceError = ref("");
let unsubscribe: (() => void) | null = null;

const auth = computed(() => status.value?.auth ?? null);
const identityText = computed(() => {
  if (!status.value) {
    return t("workIntegration.identity.checking");
  }
  if (!auth.value?.cliInstalled) {
    return t("workIntegration.identity.notInstalled");
  }
  if (!auth.value?.available) {
    return t("workIntegration.identity.notLoggedIn");
  }
  return auth.value.userName
    ? t("workIntegration.identity.loggedIn", { name: auth.value.userName })
    : t("workIntegration.identity.loggedInNoName");
});

const canCollect = computed(() => !!auth.value?.available && !collecting.value);

const RANGES: WorkRange[] = ["today", "week", "all"];

function statusLabel(value: WorkItemStatus): string {
  return t(`workIntegration.status.${value}`);
}

/** 来源结局色：无权用错误色；读取失败用警示色，避免让人误以为要去查权限 */
function sourceTone(status: WorkSourceStatus["status"]): string {
  if (status === "ok") {
    return "text-[var(--color-ok)]";
  }
  if (status === "denied") {
    return "text-[var(--color-del)]";
  }
  if (status === "failed") {
    return "text-[var(--color-accent-2)]";
  }
  return "text-[var(--color-mut)]";
}

/** 只有这两个码属于「跳过原因」，其余都按错误码找；分开查避免 i18n 缺键告警 */
const SKIP_REASONS = new Set(["scope_not_granted", "scope_unverified"]);

/**
 * 来源原因翻成可读文案；未知码原样透出，不隐藏信息也不显示未解析的键名。
 * scope 类原因形如 `scope_not_granted:search:message`，冒号后是缺失的 scope 列表。
 */
function sourceReason(reason: string): string {
  const [code, ...rest] = reason.split(":");
  const missing = rest.join(":").split(",").filter(Boolean);
  if (code === "scope_not_granted" && missing.length) {
    return t("workIntegration.runs.reasons.scope_not_granted_missing", {
      scopes: missing.join(", "),
    });
  }
  const group = SKIP_REASONS.has(reason) ? "reasons" : "errors";
  const key = `workIntegration.runs.${group}.${reason}`;
  const text = t(key);
  return text === key ? reason : text;
}

async function onRunNow() {
  await store.runNow();
}

async function onAdvance(item: WorkItem) {
  advanceError.value = "";
  if (item.sessionId) {
    await openSessionById(item.sessionId);
    return;
  }
  const result = await store.advance(item.id);
  if (!result.ok && result.reason) {
    advanceError.value = t(`workIntegration.blocked.${result.reason}`, t("workIntegration.blocked.not_authorized"));
  }
}

async function onConfirmDone(item: WorkItem) {
  await store.setItemStatus(item.id, "done");
}

function onDayPolicyChange(event: Event) {
  const value = (event.target as HTMLSelectElement).value as WorkAccessDayPolicy;
  void store.setSettings({ accessDayPolicy: value });
}

async function onPickWorkspace() {
  const picked = await window.zen?.agent.pickDirectory();
  if (picked) {
    await store.setSettings({ workspacePath: picked });
  }
}

async function onPickItemWorkspace(item: WorkItem) {
  const picked = await window.zen?.agent.pickDirectory();
  if (picked) {
    await store.assignWorkspace(item.id, picked);
  }
}

onMounted(async () => {
  unsubscribe = store.subscribe();
  await store.refresh();
});

onBeforeUnmount(() => {
  unsubscribe?.();
});
</script>

<template>
  <section class="flex h-full min-h-0 flex-col overflow-hidden">
    <!-- 页头：身份 + 立即收集 + 最近一次收集 -->
    <header class="flex flex-none items-start gap-3 border-b border-[var(--color-line-soft)] px-6 py-4">
      <FeishuLogo class="mt-0.5 size-[28px] shrink-0" />
      <div class="min-w-0 flex-1">
        <h1 class="text-[15px] font-semibold text-[var(--color-txt-strong)]">
          {{ t("workIntegration.title") }}
        </h1>
        <p class="mt-0.5 text-[12px] text-[var(--color-mut)]">{{ identityText }}</p>
        <p class="mt-0.5 text-[12px] text-[var(--color-dim)]">
          {{ t("workIntegration.identity.changeHint") }}
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <Button variant="outline" size="sm" :disabled="!canCollect" @click="onRunNow">
          {{ collecting ? t("workIntegration.actions.running") : t("workIntegration.actions.runNow") }}
        </Button>
      </div>
    </header>

    <nav class="flex flex-none items-center gap-1 border-b border-[var(--color-line-soft)] px-6 py-2">
      <Button
        v-for="key in (['items', 'runs', 'settings'] as const)"
        :key="key"
        variant="ghost"
        size="sm"
        :class="tab === key ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]' : 'text-[var(--color-mut)]'"
        @click="tab = key"
      >
        {{ t(`workIntegration.tabs.${key}`) }}
      </Button>
      <span class="flex-1" />
      <template v-if="tab === 'items'">
        <Button
          v-for="value in RANGES"
          :key="value"
          variant="ghost"
          size="sm"
          :class="range === value ? 'text-[var(--color-txt-strong)]' : 'text-[var(--color-mut)]'"
          @click="store.setRange(value)"
        >
          {{ t(`workIntegration.range.${value}`) }}
        </Button>
      </template>
    </nav>

    <p v-if="error" class="flex-none px-6 pt-2 text-[12px] text-[var(--color-del)]">
      {{ t(`workIntegration.runs.errors.${error}`, error) }}
    </p>
    <p v-if="advanceError" class="flex-none px-6 pt-2 text-[12px] text-[var(--color-del)]">
      {{ advanceError }}
    </p>

    <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
      <!-- 任务 -->
      <div v-if="tab === 'items'" class="flex flex-col gap-2">
        <p v-if="!items.length" class="py-10 text-center text-[13px] text-[var(--color-mut)]">
          {{ runs.length ? t("workIntegration.item.emptyRange") : t("workIntegration.item.emptyAll") }}
        </p>
        <article
          v-for="item in items"
          :key="item.id"
          class="rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3"
          :data-item-id="item.id"
        >
          <div class="flex items-start gap-2">
            <div class="min-w-0 flex-1">
              <p class="truncate text-[13px] font-medium text-[var(--color-txt-strong)]">{{ item.title }}</p>
              <p class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--color-mut)]">
                <span>{{ item.ownerName || t("workIntegration.blocked.owner_unknown") }}</span>
                <span>{{ item.dueAt ? new Date(item.dueAt).toLocaleDateString() : t("workIntegration.item.dueNone") }}</span>
                <span>{{ item.projectHint || t("workIntegration.item.noProject") }}</span>
                <span>{{ t("workIntegration.item.sources", { n: item.sources.length }) }}</span>
              </p>
              <p v-if="item.blockedReason" class="mt-1 text-[12px] text-[var(--color-accent-2)]">
                {{ t(`workIntegration.blocked.${item.blockedReason}`, item.blockedReason) }}
              </p>
            </div>
            <span class="shrink-0 rounded-full bg-[var(--color-side-hover)] px-2 py-0.5 text-[11px] text-[var(--color-mut)]">
              {{ statusLabel(item.status) }}
            </span>
          </div>

          <ul v-if="item.sources.length" class="mt-2 flex flex-col gap-1">
            <li v-for="source in item.sources" :key="source.id" class="text-[12px] text-[var(--color-dim)]">
              <span class="text-[var(--color-mut)]">{{ source.sourceName }}</span>
              <span class="mx-1">·</span>{{ source.excerpt }}
            </li>
          </ul>

          <div class="mt-2 flex flex-wrap items-center gap-2">
            <Button
              v-if="item.status !== 'done'"
              size="sm"
              variant="outline"
              @click="onAdvance(item)"
            >
              {{ item.sessionId ? t("workIntegration.actions.advanceAgain") : t("workIntegration.actions.advance") }}
            </Button>
            <Button v-if="!item.workspacePath" size="sm" variant="ghost" @click="onPickItemWorkspace(item)">
              {{ t("workIntegration.actions.chooseDir") }}
            </Button>
            <Button v-if="item.status !== 'done'" size="sm" variant="ghost" @click="onConfirmDone(item)">
              {{ t("workIntegration.actions.confirmDone") }}
            </Button>
            <Button v-else size="sm" variant="ghost" @click="store.setItemStatus(item.id, 'todo')">
              {{ t("workIntegration.actions.reopen") }}
            </Button>
          </div>
        </article>
      </div>

      <!-- 收集记录 -->
      <div v-else-if="tab === 'runs'" class="flex flex-col gap-2">
        <p v-if="!runs.length" class="py-10 text-center text-[13px] text-[var(--color-mut)]">
          {{ t("workIntegration.runs.empty") }}
        </p>
        <article
          v-for="run in runs"
          :key="run.id"
          class="rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3 text-[12px]"
        >
          <div class="flex items-center gap-2">
            <span :class="run.ok ? 'text-[var(--color-ok)]' : 'text-[var(--color-del)]'">
              {{ run.ok ? t("workIntegration.runs.ok") : t("workIntegration.runs.failed") }}
            </span>
            <span class="text-[var(--color-mut)]">{{ new Date(run.startedAt).toLocaleString() }}</span>
            <span class="text-[var(--color-dim)]">
              {{ t("workIntegration.runs.window") }}
              {{ new Date(run.windowStart).toLocaleTimeString() }}–{{ new Date(run.windowEnd).toLocaleTimeString() }}
            </span>
          </div>
          <p class="mt-1 text-[var(--color-mut)]">
            {{ t("workIntegration.runs.scanned", { messages: run.messagesScanned, minutes: run.minutesCount }) }}
            · {{ t("workIntegration.runs.created", { n: run.itemsNew }) }}
            · {{ t("workIntegration.runs.merged", { n: run.itemsMerged }) }}
            <!-- 只表达「任务项被跳过」；来源级跳过在各来源行里显示 -->
            <template v-if="run.itemsSkipped > 0">
              · {{ t("workIntegration.runs.skipped", { n: run.itemsSkipped }) }}
            </template>
          </p>
          <ul
            v-if="run.sources?.length"
            class="mt-2 flex flex-col gap-0.5 border-t border-[var(--color-line-soft)] pt-2"
            :aria-label="t('workIntegration.runs.sourcesTitle')"
          >
            <li
              v-for="source in run.sources"
              :key="source.id"
              class="flex flex-wrap items-center gap-x-2"
              :data-source="source.id"
            >
              <span class="text-[var(--color-mut)]">{{ t(`workIntegration.runs.sources.${source.id}`) }}</span>
              <span :class="sourceTone(source.status)">
                {{
                  source.status === "ok"
                    ? t("workIntegration.runs.sourceStatus.ok", { n: source.count })
                    : t(`workIntegration.runs.sourceStatus.${source.status}`)
                }}
              </span>
              <span v-if="source.reason" class="text-[var(--color-dim)]">{{ sourceReason(source.reason) }}</span>
            </li>
          </ul>
          <p v-if="run.error" class="mt-1 text-[var(--color-del)]">
            {{ t(`workIntegration.runs.errors.${run.error}`, run.error) }}
          </p>
        </article>
      </div>

      <!-- 设置 -->
      <div v-else class="flex max-w-[720px] flex-col gap-5">
        <section class="flex flex-col gap-2">
          <label class="flex items-center gap-2 text-[13px] text-[var(--color-txt)]">
            <input
              type="checkbox"
              :checked="settings?.enabled"
              @change="store.setSettings({ enabled: ($event.target as HTMLInputElement).checked })"
            />
            {{ t("workIntegration.settings.enabled") }}
          </label>
          <div class="flex items-center gap-2 text-[12px] text-[var(--color-mut)]">
            <span>{{ t("workIntegration.settings.interval") }}</span>
            <select
              class="rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-transparent px-2 py-1"
              :value="settings?.intervalMinutes"
              @change="store.setSettings({ intervalMinutes: Number(($event.target as HTMLSelectElement).value) })"
            >
              <option v-for="minutes in [15, 30, 60, 180, 360]" :key="minutes" :value="minutes">
                {{ minutes }} min
              </option>
            </select>
            <span>{{ t("workIntegration.settings.intervalHint") }}</span>
          </div>
          <div class="flex items-center gap-2 text-[12px] text-[var(--color-mut)]">
            <span>{{ t("workIntegration.settings.dayPolicy") }}</span>
            <select
              data-setting="access-day-policy"
              class="rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-transparent px-2 py-1"
              :aria-label="t('workIntegration.settings.dayPolicy')"
              :value="settings?.accessDayPolicy"
              @change="onDayPolicyChange"
            >
              <option v-for="policy in WORK_ACCESS_DAY_POLICIES" :key="policy" :value="policy">
                {{ t(`workIntegration.settings.dayPolicyOptions.${policy}`) }}
              </option>
            </select>
          </div>
          <p class="text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.settings.dayPolicyHint") }}</p>
          <!-- 受限提示（不是报错）：例如年度法定日期数据未覆盖时自动收集被暂停 -->
          <p
            v-if="status?.dayPolicyNote"
            data-day-policy-note
            class="text-[12px] text-[var(--color-accent-2)]"
          >
            {{ status.dayPolicyNote }}
          </p>
        </section>

        <section class="flex flex-col gap-2">
          <label class="flex items-center gap-2 text-[13px] text-[var(--color-txt)]">
            <input
              type="checkbox"
              :checked="settings?.autoAdvance"
              :disabled="!settings?.workspacePath"
              @change="store.setSettings({ autoAdvance: ($event.target as HTMLInputElement).checked })"
            />
            {{ t("workIntegration.settings.autoAdvance") }}
          </label>
          <p class="text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.settings.autoAdvanceHint") }}</p>
          <div class="flex items-center gap-2 text-[12px]">
            <span class="text-[var(--color-mut)]">{{ t("workIntegration.settings.workspace") }}:</span>
            <span class="truncate text-[var(--color-txt)]">
              {{ settings?.workspacePath || t("workIntegration.settings.workspaceEmpty") }}
            </span>
            <Button variant="outline" size="sm" @click="onPickWorkspace">
              {{ t("workIntegration.settings.pickWorkspace") }}
            </Button>
          </div>
        </section>

        <p class="text-[12px] text-[var(--color-dim)]">{{ t("workIntegration.settings.privacy") }}</p>
      </div>
    </div>
  </section>
</template>
