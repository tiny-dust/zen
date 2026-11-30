<script setup lang="ts">
import { IconChevronDown as ChevronDown, IconGitFork as GitGraphIcon, IconSparkles as Sparkles, IconX as X } from "@tabler/icons-vue";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import GitBranchesSection from "@/components/right/GitBranchesSection.vue";
import GitChangesSection from "@/components/right/GitChangesSection.vue";
import GitCommitsSection from "@/components/right/GitCommitsSection.vue";
import GitStashesSection from "@/components/right/GitStashesSection.vue";
import DiffView from "@/components/right/DiffView.vue";
import FileLabel from "@/components/files/FileLabel.vue";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { useMediaQuery } from "@/composables/useMediaQuery";
import GitRepositoryPicker from "@/components/git/GitRepositoryPicker.vue";
import { useChatStore } from "@/stores/chat";
import { useGitStore } from "@/stores/git";
import { useLayoutStore } from "@/stores/layout";
import { cn } from "@/lib/utils";

/**
 * 右侧 Git 面板（VS Code 式布局）：
 * - 左侧窄栏：变更 / 分支 / 贮藏 三个可折叠分区（展开态本组件持有，数据按需加载）
 * - 右侧 tab 区：「图谱」固定 tab（不可关闭）+ 点击变更文件追加的文件 diff tab（可关多个）
 * 左栏宽度可拖拽调整。
 */

type SectionId = "changes" | "branches" | "stashes";

const gitStore = useGitStore();
const chatStore = useChatStore();
const layoutStore = useLayoutStore();
const isWide = useMediaQuery("(min-width: 1100px)");
const showRepositoryPicker = computed(() => !isWide.value || !layoutStore.sessionOpen);
const { t } = useI18n();

function addReviewComment(feedback: { path: string; line: number; side: "old" | "new"; text: string }) {
  const location = `${feedback.path}:${feedback.line}`;
  const side = t(feedback.side === "old" ? "panels.reviewOldSide" : "panels.reviewNewSide");
  chatStore.insertAtComposerCaret(
    t("panels.reviewFeedbackPrompt", { location, text: feedback.text, side }),
  );
}

/** 默认只展开变更分区；其余分区首次展开时再取数 */
const openSections = ref(new Set<SectionId>(["changes"]));

function toggleSection(id: SectionId) {
  const next = new Set(openSections.value);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  openSections.value = next;
}

/** 左栏宽度（px）：由 Resizable 的 min/max 钳制，这里只跟随 */
const sidebarWidth = ref(260);
const SIDEBAR_MIN = 240;
const SIDEBAR_MAX = 420;

function onSidebarResize(size: number) {
  sidebarWidth.value = size;
}

onMounted(() => {
  gitStore.startStatusWatch();
  // 图谱 tab 常驻可见，历史与分支随面板打开即加载
  void gitStore.refreshLog();
  void gitStore.refreshBranches();
});
onUnmounted(() => gitStore.stopStatusWatch());

/** 分区首次展开 / 工作区切换后按需刷新数据源 */
function refreshOpenSections() {
  if (openSections.value.has("branches")) {
    void gitStore.refreshBranches();
  }
  if (openSections.value.has("stashes")) {
    void gitStore.refreshStashes();
  }
}

watch(openSections, refreshOpenSections);
watch(() => gitStore.cwd(), refreshOpenSections);

function tabLabel(path: string): string {
  return path.split("/").pop() ?? path;
}

function onTabKeydown(event: KeyboardEvent) {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key)) {
    return;
  }
  const tabs = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]'));
  const current = (event.target as HTMLElement).closest('[role="tab"]');
  const index = tabs.indexOf(current as HTMLElement);
  if (index < 0) {
    return;
  }
  event.preventDefault();
  const next = tabs[(index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
  const path = next === tabs[0] ? "graph" : gitStore.diffTabs[tabs.indexOf(next) - 1];
  if (path === "graph") {
    gitStore.activeDiffTab = "graph";
  } else if (path) {
    gitStore.openFileTab(path);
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

/** git 面板新增文案统一放 git-panel 模块（命名空间 git-panel） */
const gp = (key: string) => t(`git-panel.gitPanel.${key}`);

/** 提交输入框：只提交已暂存内容（VS Code Source Control 语义） */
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
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-1">
    <GitRepositoryPicker v-if="showRepositoryPicker" class="flex-none px-1" />
    <ResizablePanelGroup direction="horizontal" class="min-h-0 flex-1">
      <!-- 左侧：变更 / 分支 / 贮藏 分区栏 -->
      <ResizablePanel
        :order="1"
        size-unit="px"
        :default-size="sidebarWidth"
        :min-size="SIDEBAR_MIN"
        :max-size="SIDEBAR_MAX"
        class="overflow-hidden"
        @resize="onSidebarResize"
      >
        <aside class="flex min-h-0 flex-col gap-1 pr-1">
        <!-- 提交框：只提交已暂存内容；暂存区为空时禁用并提示先暂存 -->
        <section class="flex flex-none flex-col gap-1">
          <Textarea
            v-model="commitMessage"
            class="min-h-14 resize-none text-[12px]"
            :placeholder="gp('commitPlaceholder')"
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

        <GitChangesSection :open="openSections.has('changes')" @toggle="toggleSection('changes')" />
        <GitBranchesSection :open="openSections.has('branches')" @toggle="toggleSection('branches')" />
        <GitStashesSection :open="openSections.has('stashes')" @toggle="toggleSection('stashes')" />
        </aside>
      </ResizablePanel>

      <ResizableHandle />

      <!-- 右侧：图谱固定 tab + 文件 diff 多 tab -->
      <ResizablePanel :order="2" class="min-w-0 overflow-hidden">
        <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-1 pl-1">
        <div class="flex min-w-0 flex-none items-center gap-0.5 overflow-x-auto" role="tablist" @keydown="onTabKeydown">
          <!-- 图谱 tab：固定，不可关闭 -->
          <Button
            variant="ghost"
            :class="tabCls('graph')"
            role="tab"
            :aria-selected="gitStore.activeDiffTab === 'graph'"
            :tabindex="gitStore.activeDiffTab === 'graph' ? 0 : -1"
            @click="gitStore.activeDiffTab = 'graph'"
          >
            <GitGraphIcon class="size-3.5 flex-none" aria-hidden="true" />
            <span class="min-w-0 truncate">{{ t("panels.graphTab") }}</span>
          </Button>
          <div
            v-for="path in gitStore.diffTabs"
            :key="path"
            :class="tabCls(path)"
          >
            <Button
              variant="ghost"
              class="h-full min-w-0 flex-1 justify-start rounded-none p-0 text-left font-normal hover:bg-transparent dark:hover:bg-transparent focus-visible:text-[var(--color-txt-strong)]"
              role="tab"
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
          <!-- 图谱 tab：泳道图谱 + 行内提交详情 -->
          <GitCommitsSection v-if="gitStore.activeDiffTab === 'graph'" />

          <!-- 文件 diff tab：与选中文件一致（selectFile 在 openFileTab 内完成加载） -->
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
      </ResizablePanel>
    </ResizablePanelGroup>
  </div>
</template>
