<script setup lang="ts">
import { IconChevronDown as ChevronDown, IconSparkles as Sparkles, IconX as X } from "@tabler/icons-vue";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import BranchPicker from "@/components/session/BranchPicker.vue";
import WorktreeList from "@/components/session/WorktreeList.vue";
import GitRepositoryPicker from "@/components/git/GitRepositoryPicker.vue";
import GitBranchCard from "@/components/right/GitBranchCard.vue";
import GitBranchesSection from "@/components/right/GitBranchesSection.vue";
import GitChangesSection from "@/components/right/GitChangesSection.vue";
import GitCommitsSection from "@/components/right/GitCommitsSection.vue";
import GitStashesSection from "@/components/right/GitStashesSection.vue";
import DiffView from "@/components/right/DiffView.vue";
import FileLabel from "@/components/files/FileLabel.vue";
import FeatureIcon from "@/components/icon/FeatureIcon.vue";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { useChatStore } from "@/stores/chat";
import { useGitStore } from "@/stores/git";
import { isMacPlatform } from "@/lib/shortcut-display";
import { cn } from "@/lib/utils";

/**
 * 右侧 Git 面板（Antumi 式单列）：
 * 仓库行 → 当前分支卡 → 操作栏（新建 / Fetch / Pull / Push / 提交）→ 视图标签（图谱 / 变更 / 分支 / 文件 diff）。
 * 窄面板（320–420px）下所有区块单列堆叠，操作按钮等宽收缩不溢出。
 */

/** 固定视图：图谱 / 变更 / 分支，其余标签是文件 diff（路径即标签 id） */
const FIXED_TABS = ["graph", "@changes", "@branches"] as const;
type FixedTab = (typeof FIXED_TABS)[number];

const gitStore = useGitStore();
const chatStore = useChatStore();
const { t } = useI18n();

function addReviewComment(feedback: { path: string; line: number; side: "old" | "new"; text: string }) {
  const location = `${feedback.path}:${feedback.line}`;
  const side = t(feedback.side === "old" ? "panels.reviewOldSide" : "panels.reviewNewSide");
  chatStore.insertAtComposerCaret(
    t("panels.reviewFeedbackPrompt", { location, text: feedback.text, side }),
  );
}

/** git 面板新增文案统一放 git-panel 模块（命名空间 git-panel） */
const gp = (key: string) => t(`git-panel.gitPanel.${key}`);

onMounted(() => {
  gitStore.startStatusWatch();
  // 图谱固定可见，历史与分支随面板打开即加载
  void gitStore.refreshLog();
  void gitStore.refreshBranches();
});
onUnmounted(() => gitStore.stopStatusWatch());

const fixedViews = computed(() => [
  { id: "graph" as const, label: t("panels.graphTab"), feature: "trace" as const, count: 0 },
  { id: "@changes" as const, label: t("panels.changesSection"), feature: "file" as const, count: gitStore.files.length },
  {
    id: "@branches" as const,
    label: t("panels.branchesSection"),
    feature: "git" as const,
    count: gitStore.branches.local.length,
  },
]);

function isFixedTab(id: string): id is FixedTab {
  return (FIXED_TABS as readonly string[]).includes(id);
}

/** 切换标签：固定视图直接改 activeDiffTab，其余按文件路径打开 diff 标签 */
function activateTab(id: string) {
  if (isFixedTab(id)) {
    gitStore.activeDiffTab = id;
    return;
  }
  gitStore.openFileTab(id);
}

function tabLabel(path: string): string {
  return path.split("/").pop() ?? path;
}

function onTabKeydown(event: KeyboardEvent) {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key)) {
    return;
  }
  const list = event.currentTarget as HTMLElement;
  const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'));
  const current = (event.target as HTMLElement).closest<HTMLElement>('[role="tab"]');
  const index = tabs.indexOf(current as HTMLElement);
  if (index < 0) {
    return;
  }
  event.preventDefault();
  const next = tabs[(index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
  const id = next?.dataset.tabId;
  if (id) {
    activateTab(id);
  }
  next?.focus();
}

function tabCls(id: string) {
  return cn(
    "flex h-7 max-w-[150px] flex-none items-center gap-1 rounded-[6px] px-2 text-left text-[12px]",
    gitStore.activeDiffTab === id
      ? "bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]"
      : "text-[var(--color-mut)] hover:text-[var(--color-txt)]",
  );
}

/** 提交输入框：只提交已暂存内容（VS Code Source Control 语义）；由操作栏「提交」展开 */
const composerOpen = computed({
  get: () => gitStore.commitPanelOpen,
  set: (value: boolean) => {
    gitStore.commitPanelOpen = value;
  },
});

const commitMessage = ref("");
const commitBusy = ref(false);
const messageBusy = ref(false);
/** 暂存区为空时禁用提交：不偷偷 add 工作区改动 */
const canCommit = computed(() => gitStore.stagedFiles.length > 0 && !gitStore.mutationBusy);

watch(() => gitStore.cwd(), () => {
  commitMessage.value = "";
});

async function submitCommit(push: boolean) {
  if (commitBusy.value || !canCommit.value) {
    return;
  }
  commitBusy.value = true;
  try {
    const result = await gitStore.commitStaged(commitMessage.value, { push });
    if (result.ok) {
      commitMessage.value = "";
    }
  } finally {
    commitBusy.value = false;
  }
}

async function generateMessage() {
  if (messageBusy.value) {
    return;
  }
  messageBusy.value = true;
  try {
    const message = await gitStore.generateMessage();
    if (message.trim()) {
      commitMessage.value = message.trim();
    }
  } finally {
    messageBusy.value = false;
  }
}

/** 远端同步（fetch / pull / push）互斥执行，结果反馈（toast/冲突提示）在 git store 内统一处理 */
type SyncOp = "fetch" | "pull" | "push";
const syncBusy = ref<SyncOp | "">("");

const syncOps: Array<{ id: SyncOp; label: string }> = [
  { id: "fetch", label: "Fetch" },
  { id: "pull", label: "Pull" },
  { id: "push", label: "Push" },
];

async function runSync(op: SyncOp) {
  if (syncBusy.value || !gitStore.cwd()) {
    return;
  }
  syncBusy.value = op;
  try {
    if (op === "fetch") {
      await gitStore.fetchRemote();
    } else if (op === "pull") {
      await gitStore.pull();
    } else {
      await gitStore.push();
    }
  } finally {
    syncBusy.value = "";
  }
}

/** 新建分支：复用会话信息卡的分支弹层（同一套 createBranch 语义） */
const newBranchOpen = ref(false);

/** 工作树清单按当前选中的仓库展示：切仓库即换一份清单 */
const selectedRepo = computed(
  () => gitStore.repositories.find((repo) => repo.path === gitStore.selectedRepositoryPath) ?? null,
);

/** 贮藏分区只挂在「变更」视图内，展开时再取数 */
const stashesOpen = ref(false);
watch(stashesOpen, (open) => {
  if (open) {
    void gitStore.refreshStashes();
  }
});
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-2">
    <GitRepositoryPicker class="flex-none" />

    <GitBranchCard
      v-if="gitStore.branch"
      class="flex-none"
      @show-changes="activateTab('@changes')"
    />

    <!-- 工作树清单：该仓库 git worktree list 登记的全部工作树（含其他工具创建的），
         只做「看到 + 打开 + 安全移除」，变更/提交仍由下方视图承担 -->
    <WorktreeList
      v-if="selectedRepo"
      class="flex-none"
      :repo-path="selectedRepo.path"
      :repo-name="selectedRepo.name"
    />

    <!-- 操作栏：四个等宽浅底按钮 + 更宽的提交按钮；窄面板下按钮内文字截断而不是溢出 -->
    <div class="grid flex-none grid-cols-[repeat(4,minmax(0,1fr))_minmax(0,1.6fr)] gap-1">
      <Popover v-model:open="newBranchOpen">
        <PopoverTrigger as-child>
          <Button
            variant="outline"
            size="xs"
            class="w-full min-w-0 px-1"
            :disabled="!gitStore.cwd() || gitStore.mutationBusy"
            :aria-label="t('panels.newBranchAction')"
            :title="t('panels.newBranchAction')"
          >
            <span class="truncate">{{ t("panels.newBranchShort") }}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" class="w-auto border-0 bg-transparent p-0 shadow-none ring-0">
          <BranchPicker @close="newBranchOpen = false" />
        </PopoverContent>
      </Popover>
      <Button
        v-for="op in syncOps"
        :key="op.id"
        variant="outline"
        size="xs"
        class="w-full min-w-0 px-1"
        :disabled="syncBusy !== '' || !gitStore.cwd()"
        :aria-label="t(`panels.${op.id}`)"
        :title="t(`panels.${op.id}`)"
        @click="runSync(op.id)"
      >
        <span class="truncate">{{ op.label }}</span>
      </Button>
      <Button
        variant="outline"
        size="xs"
        class="w-full min-w-0 px-1 font-semibold text-[var(--color-txt-strong)]"
        :disabled="!gitStore.cwd()"
        :aria-expanded="composerOpen"
        :aria-label="gp('commit')"
        @click="composerOpen = !composerOpen"
      >
        <span class="truncate">{{ gp("commit") }}</span>
      </Button>
    </div>

    <!-- 提交框：由操作栏「提交」展开；只提交已暂存内容 -->
    <section v-if="composerOpen" class="flex flex-none flex-col gap-1">
      <Textarea
        v-model="commitMessage"
        class="min-h-14 resize-none text-[12px]"
        :placeholder="t('git-panel.gitPanel.commitPlaceholder', { shortcut: isMacPlatform() ? '⌘Enter' : 'Ctrl+Enter' })"
        :aria-label="gp('commit')"
        rows="2"
        @keydown.meta.enter.prevent="submitCommit(false)"
        @keydown.ctrl.enter.prevent="submitCommit(false)"
      />
      <div class="flex items-center gap-1">
        <Button
          variant="ghost"
          size="icon-xs"
          :aria-label="gp('generateMessage')"
          :title="gp('generateMessage')"
          :disabled="messageBusy || gitStore.mutationBusy"
          @click="generateMessage"
        >
          <Sparkles :class="messageBusy ? 'animate-pulse' : ''" />
        </Button>
        <Button
          size="xs"
          class="min-w-0 flex-1"
          :disabled="!canCommit || commitBusy"
          @click="submitCommit(false)"
        >
          {{ gp("commit") }}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger as-child>
            <Button
              variant="ghost"
              size="icon-xs"
              :aria-label="gp('commitAndPush')"
              :title="gp('commitAndPush')"
              :disabled="!canCommit || commitBusy"
            >
              <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem :disabled="!canCommit" @select="submitCommit(true)">
              {{ gp("commitAndPush") }}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <p
        v-if="!gitStore.stagedFiles.length"
        class="m-0 px-0.5 text-[10px] leading-snug text-[var(--color-dim)]"
      >
        {{ gp("nothingStagedHint") }}
      </p>
    </section>

    <!-- 视图标签：图谱 / 变更 / 分支固定，文件 diff 追加在后 -->
    <div
      class="flex min-w-0 flex-none items-center gap-0.5 overflow-x-auto"
      role="tablist"
      :aria-label="t('panels.panelAria')"
      @keydown="onTabKeydown"
    >
      <Button
        v-for="view in fixedViews"
        :key="view.id"
        variant="ghost"
        :data-tab-id="view.id"
        :class="tabCls(view.id)"
        role="tab"
        :aria-selected="gitStore.activeDiffTab === view.id"
        :tabindex="gitStore.activeDiffTab === view.id ? 0 : -1"
        @click="activateTab(view.id)"
      >
        <FeatureIcon :name="view.feature" class="size-3.5 flex-none" />
        <span class="min-w-0 truncate">{{ view.label }}</span>
        <span
          v-if="view.count"
          class="flex-none text-[10px] tabular-nums text-[var(--color-dim)]"
        >
          {{ view.count }}
        </span>
      </Button>
      <div v-for="path in gitStore.diffTabs" :key="path" :class="tabCls(path)">
        <Button
          variant="ghost"
          class="h-full min-w-0 flex-1 justify-start rounded-none p-0 text-left font-normal hover:bg-transparent dark:hover:bg-transparent focus-visible:text-[var(--color-txt-strong)]"
          role="tab"
          :data-tab-id="path"
          :aria-selected="gitStore.activeDiffTab === path"
          :tabindex="gitStore.activeDiffTab === path ? 0 : -1"
          :title="path"
          @click="gitStore.openFileTab(path)"
        >
          <span class="min-w-0 truncate font-[family-name:var(--font-mono)]">{{ tabLabel(path) }}</span>
        </Button>
        <span
          class="flex-none rounded-[3px] bg-[var(--color-np-btn-bg)] px-1 text-[9px] leading-[14px] text-[var(--color-mut)]"
        >
          {{ gitStore.diffSideOf(path) === "staged" ? gp("stagedBadge") : gp("unstagedBadge") }}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          class="ml-0.5 size-4 flex-none rounded text-[var(--color-dim)] hover:text-[var(--color-txt)]"
          :aria-label="t('panels.closeDiffTab')"
          @click="gitStore.closeDiffTab(path)"
        >
          <X class="size-3" />
        </Button>
      </div>
    </div>

    <div class="flex min-h-0 flex-1 flex-col">
      <GitCommitsSection v-if="gitStore.activeDiffTab === 'graph'" />

      <!-- 变更视图：变更分组 + 贮藏（贮藏折叠，展开即取数） -->
      <div v-else-if="gitStore.activeDiffTab === '@changes'" class="flex min-h-0 flex-1 flex-col gap-1">
        <GitChangesSection :open="true" :collapsible="false" />
        <GitStashesSection :open="stashesOpen" @toggle="stashesOpen = !stashesOpen" />
      </div>

      <GitBranchesSection
        v-else-if="gitStore.activeDiffTab === '@branches'"
        :open="true"
        :collapsible="false"
      />

      <!-- 文件 diff 标签：与选中文件一致（selectFile 在 openFileTab 内完成加载） -->
      <template v-else>
        <div v-if="gitStore.selectedPath" class="flex flex-none items-center gap-1 pb-1">
          <FileLabel
            :path="gitStore.selectedPath"
            class="min-w-0 flex-1 font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-mut)]"
          />
        </div>
        <p
          v-if="gitStore.diffLoading"
          class="m-0 flex flex-1 items-center justify-center text-[12px] text-[var(--color-dim)]"
        >
          {{ t("panels.loadingDiff") }}
        </p>
        <DiffView
          v-else-if="gitStore.diff"
          :diff="gitStore.diff"
          :path="gitStore.selectedPath"
          :staged="gitStore.diffSide === 'staged'"
          commentable
          @comment="addReviewComment"
        />
        <p
          v-else
          class="m-0 flex flex-1 items-center justify-center text-[12px] text-[var(--color-dim)]"
        >
          {{ t("panels.noDiffContent") }}
        </p>
      </template>
    </div>
  </div>
</template>
