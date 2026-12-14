<script setup lang="ts">
import { IconExternalLink as ExternalLink, IconFolderRoot as FolderGit, IconRefresh as RefreshCw } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import type { GitRepository } from "@vela/shared";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useGitStore } from "@/stores/git";

/**
 * Git 面板的仓库选择行（Antumi 式）：一行圆角输入样式的下拉（仓库图标 + 仓库 · 分支），
 * 右侧图标按钮负责「在外部打开仓库目录」与重新扫描。
 */
const { t } = useI18n();
const gitStore = useGitStore();

const current = computed(
  () => gitStore.repositories.find((item) => item.path === gitStore.selectedRepositoryPath) ?? null,
);

function location(repo: GitRepository): string {
  if (repo.relativePath === ".") return repo.name;
  if (repo.relativePath === "..") return `${repo.name} (..)`;
  return repo.relativePath;
}

async function select(path: unknown) {
  if (typeof path !== "string") return;
  try {
    await gitStore.selectRepository(path);
  } catch (error) {
    gitStore.repositoryError = error instanceof Error ? error.message : String(error);
  }
}

async function refresh() {
  try {
    await gitStore.refreshRepositories();
    await gitStore.refreshStatus();
  } catch (error) {
    gitStore.repositoryError = error instanceof Error ? error.message : String(error);
  }
}

/** 在系统文件管理器 / 默认应用中打开仓库目录（shell.openPath，非 http 链接） */
async function openExternally() {
  const path = current.value?.path;
  if (!path) {
    return;
  }
  const result = await window.vela?.shell.openPath(path);
  if (result && !result.ok) {
    gitStore.repositoryError = result.error ?? t("panels.openFailed");
  }
}
</script>

<template>
  <div class="flex min-w-0 flex-col gap-1">
    <div
      class="flex min-w-0 items-center gap-1 rounded-[var(--radius-md)] border border-[var(--color-line)] bg-[var(--color-input-bg)] pl-2 pr-1"
      role="group"
      :aria-label="t('panels.gitRepositories')"
    >
      <FolderGit class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
      <Select :model-value="gitStore.selectedRepositoryPath" @update:model-value="select">
        <SelectTrigger
          size="sm"
          class="min-w-0 flex-1 rounded-none border-0 bg-transparent px-1 text-[12px] text-[var(--color-txt)] focus-visible:border-0 focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
          :disabled="gitStore.repositoriesLoading || !gitStore.repositories.length || gitStore.mutationBusy"
          :aria-label="t('panels.selectGitRepository')"
          :title="current?.path"
        >
          <SelectValue
            :placeholder="gitStore.repositoriesLoading ? t('panels.scanningGitRepositories') : t('panels.noGitRepositories')"
          />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectItem v-for="repo in gitStore.repositories" :key="repo.path" :value="repo.path">
              {{ location(repo) }} · {{ gitStore.repositoryBranches[repo.path] || t("panels.unknownGitBranch") }}
            </SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>
      <Button
        variant="ghost"
        size="icon-xs"
        class="flex-none text-[var(--color-mut)]"
        :aria-label="t('panels.openRepositoryExternally')"
        :title="t('panels.openRepositoryExternally')"
        :disabled="!current"
        @click="openExternally"
      >
        <ExternalLink class="size-3.5" aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        class="flex-none text-[var(--color-mut)]"
        :aria-label="t('panels.rescanGitRepositories')"
        :title="t('panels.rescanGitRepositories')"
        :disabled="gitStore.repositoriesLoading || gitStore.mutationBusy"
        @click="refresh"
      >
        <RefreshCw :class="['size-3.5', gitStore.repositoriesLoading ? 'animate-spin' : '']" aria-hidden="true" />
      </Button>
    </div>
    <p v-if="gitStore.repositoryError" class="m-0 text-[11px] text-[var(--color-err)]" role="alert">
      {{ gitStore.repositoryError }}
    </p>
  </div>
</template>
