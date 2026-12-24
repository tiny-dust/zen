<script setup lang="ts">
import ResourceNotice from "@/components/base/ResourceNotice.vue";
import { IconSparkles, IconExternalLink as ExternalLink, IconFolderOpen as FolderOpen, IconLoader2 as Loader2, IconPackageImport as PackagePlus, IconRefresh as RefreshCw, IconSearch as Search, IconShieldCheck as ShieldCheck, IconTrash as Trash2, IconUpload as Upload } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAgentStore } from "@/stores/agent";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";
import { skillSourceLabel } from "@/lib/skill-source";

import type { SkillMarketHit, SkillSummary, SkillUpdateInfo } from "@vela/shared";

type SkillUpdateResult = { state: "updating" | "ok" | "error"; message: string };

const agentStore = useAgentStore();
const { skills, settings } = storeToRefs(agentStore);

const { t } = useI18n();

type Tab = "installed" | "market";
const tab = ref<Tab>("installed");
const marketQuery = ref("");
const marketItems = ref<SkillMarketHit[]>([]);
const marketLoading = ref(false);
const marketError = ref("");
const busyId = ref("");
const statusMsg = ref("");
const newSkillPath = ref("");
const refreshing = ref(false);
const updateMap = ref<Record<string, SkillUpdateInfo>>({});
const resultMap = ref<Record<string, SkillUpdateResult>>({});
const batchRunning = ref(false);
const batchProgress = ref({ done: 0, total: 0 });
/** 扫描目录管理在独立弹窗里，列表页只留入口 */
const dirsOpen = ref(false);

/** 同名技能只保留一条（与 listSkills 去重优先级一致：先出现的胜出） */
function dedupeByName<T extends { name: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const key = item.name.trim().toLowerCase();
    if (key && seen.has(key)) {
      continue;
    }
    if (key) {
      seen.add(key);
    }
    result.push(item);
  }
  return result;
}

const installedSkills = computed(() => dedupeByName(skills.value));
const displayMarketItems = computed(() => dedupeByName(marketItems.value));

/** 已安装列表本地过滤：按名称 / 描述 / 目录匹配 */
const installedQuery = ref("");
const filteredSkills = computed(() => {
  const query = installedQuery.value.trim().toLowerCase();
  if (!query) {
    return installedSkills.value;
  }
  return installedSkills.value.filter(
    (skill) =>
      skill.name.toLowerCase().includes(query) ||
      (skill.description ?? "").toLowerCase().includes(query) ||
      skill.dir.toLowerCase().includes(query),
  );
});

/** 市场 hit 是否已安装：hit.skillId / hit.name 与本地技能 id/name（含目录尾段）比对 */
function isInstalledHit(hit: SkillMarketHit): boolean {
  const skillId = hit.skillId.trim().toLowerCase();
  const name = hit.name.trim().toLowerCase();
  return skills.value.some((skill) => {
    const id = skill.id.replace(/\\/g, "/").toLowerCase();
    const base = id.split("/").filter(Boolean).pop() ?? id;
    const localName = skill.name.trim().toLowerCase();
    return (
      base === skillId ||
      localName === skillId ||
      base === name ||
      localName === name
    );
  });
}

function updateOf(skill: SkillSummary): SkillUpdateInfo | undefined {
  return updateMap.value[skill.id];
}

function resultOf(skill: SkillSummary): SkillUpdateResult | undefined {
  return resultMap.value[skill.id];
}

function truncateText(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function resultText(skill: SkillSummary): string {
  const result = resultMap.value[skill.id];
  if (!result) {
    return "";
  }
  if (result.state === "updating") {
    return t("sidebar.skillsDialog.updating");
  }
  if (result.state === "ok") {
    return t("sidebar.skillsDialog.updateOk");
  }
  return result.message
    ? t("sidebar.skillsDialog.updateFailedWith", { message: truncateText(result.message) })
    : t("sidebar.skillsDialog.updateFailed");
}

function resultCls(skill: SkillSummary): string {
  const state = resultMap.value[skill.id]?.state;
  if (state === "ok") {
    return "text-[var(--color-ok)]";
  }
  if (state === "error") {
    return "text-[var(--color-danger-fg)]";
  }
  return "text-[var(--color-mut)]";
}

const updatableSkills = computed(() =>
  installedSkills.value.filter((skill) => updateOf(skill)?.hasUpdate),
);

onMounted(() => {
  statusMsg.value = "";
  resultMap.value = {};
  installedQuery.value = "";
  void refreshAll();
  void agentStore.refreshMcp();
});

/** 刷新序号：进入页面与手动刷新可能并发触发，仅最新一轮的结果生效 */
let refreshSeq = 0;

/** 刷新：本地重扫 + 查询上游是否可更新 */
async function refreshAll() {
  const seq = ++refreshSeq;
  refreshing.value = true;
  statusMsg.value = t("sidebar.skillsDialog.refreshingAndChecking");
  try {
    await agentStore.refreshSkills();
    const zen = window.vela;
    if (!zen?.skills?.marketCheckUpdates) {
      if (seq === refreshSeq) {
        updateMap.value = {};
        statusMsg.value = t("sidebar.skillsDialog.refreshedLocal");
      }
      return;
    }
    // skills 是响应式代理，IPC 结构化克隆不支持 Proxy，必须传纯对象
    const plain = skills.value.map((skill) => ({ ...skill }));
    const result = await zen.skills.marketCheckUpdates(plain);
    // 已有更新的刷新在跑，丢弃过期结果
    if (seq !== refreshSeq) {
      return;
    }
    const map: Record<string, SkillUpdateInfo> = {};
    for (const item of result.items ?? []) {
      map[item.id] = item;
    }
    updateMap.value = map;
    const updatable = (result.items ?? []).filter((item) => item.hasUpdate);
    if (!result.ok) {
      statusMsg.value = result.error || t("sidebar.skillsDialog.updateCheckFailed");
    } else if (updatable.length) {
      statusMsg.value = t("sidebar.skillsDialog.foundUpdatable", { n: updatable.length });
    } else {
      statusMsg.value = t("sidebar.skillsDialog.upToDate");
    }
  } catch (error) {
    if (seq !== refreshSeq) {
      return;
    }
    updateMap.value = {};
    statusMsg.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (seq === refreshSeq) {
      refreshing.value = false;
    }
  }
}

let marketSeq = 0;

async function searchMarket() {
  const zen = window.vela;
  if (!zen?.skills) {
    marketError.value = t("sidebar.skillsDialog.marketIpcUnavailable");
    return;
  }
  const seq = ++marketSeq;
  marketLoading.value = true;
  marketError.value = "";
  try {
    const result = await zen.skills.marketSearch(marketQuery.value.trim() || "skills");
    if (seq !== marketSeq) return;
    marketItems.value = result.items;
    if (!result.ok) {
      marketError.value = result.error || t("sidebar.skillsDialog.searchFailed");
    }
  } catch (error) {
    if (seq !== marketSeq) return;
    marketError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (seq === marketSeq) marketLoading.value = false;
  }
}

async function installSkill(hit: SkillMarketHit) {
  const zen = window.vela;
  if (!zen?.skills || busyId.value || batchRunning.value) {
    return;
  }
  busyId.value = hit.id;
  statusMsg.value = t("sidebar.skillsDialog.installingSkill", { name: hit.name });
  try {
    // hit 是响应式代理，ipcRenderer.invoke 结构化克隆不支持 Proxy，必须传纯对象
    const result = await zen.skills.marketInstall({ ...hit });
    if (result.ok) {
      statusMsg.value = result.dir
        ? t("sidebar.skillsDialog.installedSkillWithDir", { name: hit.name, dir: result.dir })
        : t("sidebar.skillsDialog.installedSkill", { name: hit.name });
      await agentStore.refreshSkills();
      tab.value = "installed";
    } else {
      statusMsg.value = result.error || t("sidebar.skillsDialog.installFailed");
    }
  } catch (error) {
    statusMsg.value = error instanceof Error ? error.message : String(error);
  } finally {
    busyId.value = "";
  }
}

/** 串行执行一次市场更新，结果写入行内 resultMap；返回是否成功 */
async function runSkillUpdate(skill: SkillSummary): Promise<boolean> {
  const zen = window.vela;
  if (!zen?.skills?.marketUpdate) {
    resultMap.value[skill.id] = { state: "error", message: t("sidebar.skillsDialog.marketIpcUnavailable") };
    return false;
  }
  resultMap.value[skill.id] = { state: "updating", message: "" };
  try {
    // skill 是响应式代理，IPC 结构化克隆不支持 Proxy，必须传纯对象
    const result = await zen.skills.marketUpdate({ ...skill });
    resultMap.value[skill.id] = {
      state: result.ok ? "ok" : "error",
      message: result.ok ? "" : result.error || t("sidebar.skillsDialog.updateFailed"),
    };
    return result.ok;
  } catch (error) {
    resultMap.value[skill.id] = {
      state: "error",
      message: error instanceof Error ? error.message : String(error),
    };
    return false;
  }
}

async function updateSkill(skill: SkillSummary) {
  if (batchRunning.value) {
    return;
  }
  busyId.value = skill.id;
  try {
    await runSkillUpdate(skill);
    await refreshAll();
  } finally {
    busyId.value = "";
  }
}

/** 全部更新：串行逐个更新（避免并发 git 操作冲突），完成后汇总并刷新 */
async function updateAll() {
  if (batchRunning.value || busyId.value) {
    return;
  }
  const targets = updatableSkills.value;
  if (!targets.length) {
    return;
  }
  batchRunning.value = true;
  batchProgress.value = { done: 0, total: targets.length };
  let okCount = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      batchProgress.value = { done: i + 1, total: targets.length };
      busyId.value = targets[i].id;
      if (await runSkillUpdate(targets[i])) {
        okCount += 1;
      }
    }
    await refreshAll();
    const failCount = targets.length - okCount;
    statusMsg.value = failCount
      ? t("sidebar.skillsDialog.updatedSomeFailed", { ok: okCount, fail: failCount })
      : t("sidebar.skillsDialog.updatedCount", { n: okCount });
  } finally {
    busyId.value = "";
    batchRunning.value = false;
  }
}

async function uninstallSkill(skill: SkillSummary) {
  const zen = window.vela;
  if (!zen?.skills || busyId.value || batchRunning.value) {
    return;
  }
  busyId.value = skill.id;
  statusMsg.value = t("sidebar.skillsDialog.uninstallingSkill", { name: skill.name });
  try {
    // skill 是响应式代理，IPC 结构化克隆不支持 Proxy，必须传纯对象
    const result = await zen.skills.uninstall({ ...skill });
    // 先刷新列表，再写结果文案，避免 refreshAll 的状态覆盖「已卸载」反馈
    await refreshAll();
    statusMsg.value = result.ok ? t("sidebar.skillsDialog.uninstalledSkill", { name: skill.name }) : result.error || t("sidebar.skillsDialog.uninstallFailed");
  } catch (error) {
    statusMsg.value = error instanceof Error ? error.message : String(error);
  } finally {
    busyId.value = "";
  }
}

async function addSkillPath() {
  try {
    const path = (newSkillPath.value.trim() || await agentStore.pickDirectory() || "").trim();
    if (!path || settings.value.skillExtraPaths.includes(path)) return;
    await agentStore.updateSettings({ skillExtraPaths: [...settings.value.skillExtraPaths, path] });
    newSkillPath.value = "";
    await refreshAll();
  } catch (error) {
    statusMsg.value = error instanceof Error ? error.message : String(error);
  }
}

async function removeSkillPath(path: string) {
  try {
    await agentStore.updateSettings({ skillExtraPaths: settings.value.skillExtraPaths.filter((item) => item !== path) });
    await refreshAll();
  } catch (error) {
    statusMsg.value = error instanceof Error ? error.message : String(error);
  }
}

/** 一键分析提示词：在公共区新会话中交给 Agent，由 Agent 读取各技能 SKILL.md 后给出冲突审计 */
const ANALYZE_PROMPT = `请对本机已安装的技能（skills）做一次冲突分析：
1. 列出技能清单（名称、来源目录、一句话用途）；
2. 找出功能重叠 / 触发条件冲突的技能；
3. 找出可能抢同一条用户指令的技能组合；
4. 指出工作流矛盾（例如同时要求 TDD 与直接实现）；
5. 给出保留 / 禁用 / 合并建议。

技能目录：~/.zen/skills、~/.claude/skills、~/.agents/skills（均以含 SKILL.md 的文件夹为单位，另见用户自定义扫描目录）。请先读取各技能的 SKILL.md 了解用途与触发方式，再下结论。
输出用中文 Markdown：先给结论表，再逐条建议；不要编造不存在的技能。`;

/** 一键分析：在公共区新建会话，预填提示词并直接发送 */
async function analyzeInNewSession() {
  const workspaceStore = useWorkspaceStore();
  workspaceStore.setActive("common");
  const chat = useChatStore();
  await chat.newTask("common");
  chat.input = ANALYZE_PROMPT;
  await chat.send();
}

const tabCls = (id: Tab) =>
  id === tab.value
    ? "rounded-md bg-[var(--color-menu-active)] px-2.5 py-1 text-[12px] text-[var(--color-txt-strong)]"
    : "rounded-md px-2.5 py-1 text-[12px] text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)]";
</script>

<template>
  <section class="resource-page">
    <header class="resource-heading">
      <div class="min-w-0 flex-1">
        <h2 class="m-0 font-semibold text-[var(--color-txt-strong)]">
          {{ t("sidebar.skillsDialog.title") }}
        </h2>
        <p class="resource-subtitle">
          {{ t("sidebar.skillsDialog.desc") }}
        </p>
      </div>
      <div class="flex max-w-full flex-wrap items-center gap-1">
        <Button variant="ghost" size="sm" @click="dirsOpen = true">
          <FolderOpen class="size-3.5" />
          {{ t("sidebar.skillsDialog.manageDirs") }}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          :disabled="refreshing"
          :title="t('sidebar.skillsDialog.refreshTitle')"
          @click="refreshAll"
        >
          <Loader2 v-if="refreshing" class="size-3.5 animate-spin" data-icon="inline-start" />
          <RefreshCw v-else :size="13" data-icon="inline-start" />
          {{ t("sidebar.skillsDialog.refresh") }}
        </Button>
      </div>
    </header>

    <div class="resource-switch flex flex-none flex-wrap items-center gap-1" role="group" :aria-label="t('sidebar.skillsDialog.title')">
      <Button
        variant="ghost"
        :aria-pressed="tab === 'installed'"
        :class="[tabCls('installed'), tab === 'installed' ? 'hover:bg-[var(--color-menu-active)] dark:hover:bg-[var(--color-menu-active)]' : 'font-normal']"
        @click="tab = 'installed'"
      >
        {{ t("sidebar.skillsDialog.installed") }}
        <span class="ml-1 text-[11px] text-[var(--color-dim)]">{{ installedSkills.length }}</span>
      </Button>
      <Button
        variant="ghost"
        :aria-pressed="tab === 'market'"
        :class="[tabCls('market'), tab === 'market' ? 'hover:bg-[var(--color-menu-active)] dark:hover:bg-[var(--color-menu-active)]' : 'font-normal']"
        @click="tab = 'market'"
      >
        {{ t("sidebar.skillsDialog.marketTab") }}
        <span v-if="displayMarketItems.length" class="ml-1 text-[11px] text-[var(--color-dim)]">{{ displayMarketItems.length }}</span>
      </Button>
    </div>

    <div class="min-h-0 flex-1 resource-scroll overflow-y-auto">
      <template v-if="tab === 'installed'">
        <div class="flex flex-col gap-3">
          <div class="flex flex-wrap items-center gap-2">
            <div v-if="installedSkills.length" class="relative min-w-40 flex-1">
              <Search
                class="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-dim)]"
                aria-hidden="true"
              />
              <Input
                v-model="installedQuery"
                type="search"
                @keydown.esc.stop="installedQuery = ''"
                class="h-8 pl-7 text-[13px]"
                :placeholder="t('sidebar.skillsDialog.searchInstalledPlaceholder')"
                :aria-label="t('sidebar.skillsDialog.searchInstalledLabel')"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              class="ml-auto h-7 text-[12px]"
              :title="t('sidebar.skillsDialog.analyzeTitle')"
              @click="analyzeInNewSession"
            >
              <ShieldCheck class="size-3.5" data-icon="inline-start" />
              {{ t("sidebar.skillsDialog.analyze") }}
            </Button>
            <Button
              v-if="updatableSkills.length >= 2"
              variant="outline"
              size="sm"
              class="h-7 text-[12px]"
              :disabled="batchRunning || !!busyId"
              :title="t('sidebar.skillsDialog.updateAllTitle')"
              @click="updateAll"
            >
              <Loader2 v-if="batchRunning" class="size-3.5 animate-spin" data-icon="inline-start" />
              <Upload v-else class="size-3.5" data-icon="inline-start" />
              {{ batchRunning ? t("sidebar.skillsDialog.updatingProgress", { done: batchProgress.done, total: batchProgress.total }) : t("sidebar.skillsDialog.updateAll") }}
            </Button>
          </div>

          <div v-if="filteredSkills.length" class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,230px),1fr))] gap-2.5">
            <Card
              v-for="skill in filteredSkills"
              :key="skill.id"
              size="sm"
              class="skill-card min-w-0 gap-0 py-0"
              :data-skill-id="skill.id"
            >
              <CardContent class="flex min-w-0 flex-1 flex-col gap-2 p-3 pb-2">
                <div class="flex min-w-0 items-start gap-2">
                  <span class="grid size-8 flex-none place-items-center rounded-[var(--radius-sm)] bg-[var(--color-sunken)] text-[var(--color-accent)]" aria-hidden="true">
                    <IconSparkles class="size-4" />
                  </span>
                  <div class="min-w-0 flex-1">
                    <div class="flex min-w-0 items-center gap-1.5">
                      <span class="min-w-0 truncate text-[13px] font-semibold text-[var(--color-txt-strong)]" :title="skill.name">{{ skill.name }}</span>
                      <Tag
                        v-if="updateOf(skill)?.hasUpdate"
                        size="compact"
                        class="flex-none border-transparent bg-[color-mix(in_srgb,var(--color-accent)_14%,transparent)]! text-[var(--color-accent)]!"
                      >
                        {{ t("sidebar.skillsDialog.updatable") }}
                      </Tag>
                    </div>
                    <Tag size="compact" variant="secondary" class="mt-1">{{ skillSourceLabel(skill) }}</Tag>
                  </div>
                </div>
                <p
                  v-if="skill.description"
                  :title="skill.description"
                  class="m-0 line-clamp-3 min-h-9 text-[12px] leading-[1.5] [overflow-wrap:anywhere] text-[var(--color-mut)]"
                >
                  {{ skill.description }}
                </p>
                <p v-else class="m-0 min-h-9 text-[12px] text-[var(--color-dim)]">—</p>
                <p :title="skill.dir" class="m-0 truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]">
                  {{ skill.dir }}
                </p>
                <p
                  v-if="resultOf(skill)"
                  class="m-0 truncate text-[10px]"
                  :class="resultCls(skill)"
                  :title="resultOf(skill)?.state === 'error' ? resultOf(skill)?.message : undefined"
                >
                  {{ resultText(skill) }}
                </p>
                <p v-else-if="updateOf(skill)?.note" class="m-0 text-[10px] text-[var(--color-dim)]">
                  {{ updateOf(skill)?.note }}
                </p>
              </CardContent>
              <CardFooter class="justify-end gap-1 border-t-0 bg-transparent px-3 pb-3 pt-0">
                <Button
                  v-if="updateOf(skill)?.hasUpdate"
                  size="sm"
                  variant="outline"
                  class="h-7 text-[12px]"
                  :disabled="batchRunning || !!busyId"
                  @click="updateSkill(skill)"
                >
                  <Loader2 v-if="busyId === skill.id" class="size-3.5 animate-spin" />
                  <Upload v-else class="size-3.5" />
                  {{ t("sidebar.skillsDialog.update") }}
                </Button>
                <Button
                  v-if="skill.removable"
                  variant="ghost"
                  size="icon-sm"
                  class="text-[var(--color-mut)] hover:text-[var(--color-danger-fg)]"
                  :disabled="batchRunning || !!busyId"
                  :aria-label="t('sidebar.skillsDialog.uninstallAria', { name: skill.name })"
                  :title="t('sidebar.skillsDialog.uninstall')"
                  @click="uninstallSkill(skill)"
                >
                  <Loader2 v-if="busyId === skill.id" class="size-3.5 animate-spin" />
                  <Trash2 v-else class="size-3.5" />
                </Button>
              </CardFooter>
            </Card>
          </div>
          <ResourceNotice v-else :icon="IconSparkles"
            :title="installedQuery.trim() ? t('sidebar.skillsDialog.noMatch', { query: installedQuery.trim() }) : t('sidebar.skillsDialog.noSkills')" />
        </div>
      </template>

      <template v-else>
        <div class="mb-2 flex items-center gap-2">
          <div class="relative min-w-0 flex-1">
            <Search
              class="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-dim)]"
              aria-hidden="true"
            />
            <Input
              v-model="marketQuery"
              class="h-8 pl-7 text-[13px]"
              :placeholder="t('sidebar.skillsDialog.marketPlaceholder')"
              @keydown.enter="searchMarket"
            />
          </div>
          <Button size="sm" :disabled="marketLoading" @click="searchMarket">
            <Loader2 v-if="marketLoading" class="size-3.5 animate-spin" />
            <Search v-else class="size-3.5" />
            {{ t("sidebar.skillsDialog.search") }}
          </Button>
        </div>
        <p v-if="marketError" class="m-0 mb-2 text-[12px] text-[var(--color-danger-fg)]">{{ marketError }}</p>
        <div class="flex flex-col gap-3">
          <div v-if="displayMarketItems.length" class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,230px),1fr))] gap-2.5">
            <Card
              v-for="hit in displayMarketItems"
              :key="hit.id"
              size="sm"
              class="min-w-0 gap-0 py-0"
              :data-market-id="hit.id"
            >
              <CardContent class="flex min-w-0 flex-1 flex-col gap-2 p-3 pb-2">
                <div class="flex min-w-0 items-start gap-2">
                  <span class="grid size-8 flex-none place-items-center rounded-[var(--radius-sm)] bg-[var(--color-sunken)] text-[var(--color-accent)]" aria-hidden="true">
                    <IconSparkles class="size-4" />
                  </span>
                  <div class="min-w-0 flex-1">
                    <span class="block truncate text-[13px] font-semibold text-[var(--color-txt-strong)]" :title="hit.name">{{ hit.name }}</span>
                    <span class="block truncate text-[11px] text-[var(--color-dim)]" :title="hit.source">{{ hit.source }}</span>
                  </div>
                </div>
                <p class="m-0 text-[11px] text-[var(--color-mut)]">
                  {{ t("sidebar.skillsDialog.installsCount", { count: hit.installs.toLocaleString() }) }}
                </p>
              </CardContent>
              <CardFooter class="justify-between gap-1 border-t-0 bg-transparent px-3 pb-3 pt-0">
                <a
                  :href="`https://skills.sh/${hit.source}/${hit.skillId}`"
                  target="_blank"
                  rel="noreferrer"
                  class="inline-flex items-center gap-1 text-[11px] text-[var(--color-dim)] hover:text-[var(--color-txt)]"
                  :aria-label="t('sidebar.skillsDialog.openOnMarket')"
                >
                  <ExternalLink class="size-3.5" />
                  skills.sh
                </a>
                <Tag v-if="isInstalledHit(hit)" size="compact" variant="secondary">
                  {{ t("sidebar.skillsDialog.installed") }}
                </Tag>
                <Button
                  v-else
                  size="sm"
                  variant="outline"
                  class="h-7 text-[12px]"
                  :disabled="batchRunning || !!busyId"
                  @click="installSkill(hit)"
                >
                  <Loader2 v-if="busyId === hit.id" class="size-3.5 animate-spin" />
                  <PackagePlus v-else class="size-3.5" />
                  {{ t("sidebar.skillsDialog.install") }}
                </Button>
              </CardFooter>
            </Card>
          </div>
          <div class="flex items-start gap-3 rounded-lg border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-3.5 py-3">
            <div class="flex-none text-[12px] font-medium text-[var(--color-txt-strong)]">skills.sh</div>
            <p class="m-0 min-w-0 flex-1 text-[12px] leading-relaxed text-[var(--color-mut)]">
              {{ t("sidebar.skillsDialog.marketInfo") }}
            </p>
          </div>
        </div>
        <p v-if="!displayMarketItems.length && !marketLoading" class="m-0 text-[12px] text-[var(--color-dim)]">
          {{ t("sidebar.skillsDialog.marketHint") }}
        </p>
      </template>
    </div>

    <div
      class="flex min-h-10 flex-none items-center gap-2 border-t border-[var(--color-line-soft)] px-6 py-2.5 text-[11px] text-[var(--color-mut)]"
    >
      <span class="min-w-0 flex-1 truncate">{{ statusMsg || t("sidebar.skillsDialog.skillDirHint") }}</span>
    </div>
  </section>

  <Dialog :open="dirsOpen" @update:open="(next) => (dirsOpen = next)">
    <DialogContent
      data-large-panel="true"
      class="flex max-h-[min(600px,calc(100vh-80px))] w-[min(520px,calc(100vw-48px))] flex-col gap-3 border border-[var(--color-line)] bg-[var(--color-popover)] p-4"
      data-testid="skill-dirs-dialog"
    >
      <DialogHeader>
        <DialogTitle class="text-[14px] font-semibold text-[var(--color-txt-strong)]">
          {{ t("sidebar.skillsDialog.scanDirsTitle") }}
        </DialogTitle>
        <DialogDescription class="text-[11px] leading-normal text-[var(--color-mut)]">
          {{ t("sidebar.skillsDialog.skillDirHint") }}
        </DialogDescription>
      </DialogHeader>

      <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
        <div class="flex flex-wrap gap-1.5">
          <Tag size="compact" variant="outline">
            <template #icon>
              <FolderOpen :size="11" data-icon="inline-start" />
            </template>
            ~/.zen/skills
          </Tag>
          <Tag size="compact" variant="outline">{{ t("sidebar.skillsDialog.compatBadge") }}</Tag>
        </div>
        <div
          v-for="path in settings.skillExtraPaths"
          :key="path"
          class="flex items-center gap-2 rounded-lg border border-[var(--color-line)] px-2.5 py-1.5"
        >
          <span class="min-w-0 flex-1 truncate text-[12px]">{{ path }}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            :aria-label="t('sidebar.skillsDialog.removeDir')"
            @click="removeSkillPath(path)"
          >
            <Trash2 :size="13" />
          </Button>
        </div>
        <div class="flex items-center gap-2">
          <Input
            v-model="newSkillPath"
            class="h-8 flex-1 text-[13px]"
            :placeholder="t('sidebar.skillsDialog.pathPlaceholder')"
            @keydown.enter="addSkillPath"
          />
          <Button variant="outline" size="sm" class="flex-none" @click="addSkillPath">{{ t("sidebar.skillsDialog.addDir") }}</Button>
        </div>
      </div>

      <DialogFooter class="flex-none">
        <Button variant="ghost" size="sm" @click="dirsOpen = false">{{ t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
