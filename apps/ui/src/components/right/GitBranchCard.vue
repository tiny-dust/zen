<script setup lang="ts">
import { IconGitBranch as GitBranch, IconExternalLink as ExternalLink } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { openAppLink } from "@/lib/browser-element";
import { useGitStore } from "@/stores/git";

/**
 * Git 面板「当前分支」卡（Antumi 式面板头）：
 * 分支名 + 改动数 / 上游领先落后，第二行展示上游分支（origin/xxx），存在 PR 时再补一行链接。
 * 只取真实字段：后端仅在配置了 upstream 时给 ahead/behind（可能是 0），
 * 缺失时箭头与上游行都不渲染，不猜 remote 名。
 */
const emit = defineEmits<{ showChanges: [] }>();

const { t } = useI18n();
const gitStore = useGitStore();

const branch = computed(() => gitStore.status?.branch ?? "");
const changes = computed(() => gitStore.files.length);
const ahead = computed(() => gitStore.status?.ahead ?? 0);
const behind = computed(() => gitStore.status?.behind ?? 0);
/** 有上游 = 后端返回了 ahead/behind（无上游时为 undefined） */
const hasUpstream = computed(
  () => gitStore.status?.ahead !== undefined || gitStore.status?.behind !== undefined,
);

/** 上游分支名（origin/xxx）：取已加载的远端跟踪分支，找不到就不显示 */
const upstream = computed(() => {
  if (!hasUpstream.value || !branch.value) {
    return "";
  }
  const match = gitStore.branches.remote.find(
    (item) => item.remote && item.name === `${item.remote}/${branch.value}`,
  );
  return match?.name ?? "";
});

/** 当前分支关联的 PR（后端查不到时为 null） */
const pullRequest = computed(() => gitStore.pullRequest);
</script>

<template>
  <section
    class="flex flex-col gap-0.5 rounded-[var(--radius-md)] border border-[var(--color-line)] bg-[var(--color-raise)] px-2.5 py-1.5"
    :aria-label="t('panels.branchesSection')"
  >
    <div class="flex min-w-0 items-center gap-1.5">
      <GitBranch class="size-3.5 flex-none text-[var(--color-accent)]" aria-hidden="true" />
      <span
        class="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--color-txt-strong)]"
        :title="branch"
      >
        {{ branch || t("panels.unknownGitBranch") }}
      </span>
      <Button
        variant="ghost"
        size="xs"
        class="h-6 flex-none gap-1 px-1 text-[10px] text-[var(--color-mut)]"
        :disabled="!changes"
        :aria-label="t('panels.showChanges')"
        :title="t('panels.showChanges')"
        @click="emit('showChanges')"
      >
        <span class="font-[family-name:var(--font-mono)]">
          {{ t("panels.changesCount", { n: changes }) }}
        </span>
        <template v-if="hasUpstream">
          <span aria-hidden="true">·</span>
          <span v-if="ahead" class="font-[family-name:var(--font-mono)] text-[var(--color-add)]">
            ↑{{ ahead }}
          </span>
          <span v-if="behind" class="font-[family-name:var(--font-mono)] text-[var(--color-err)]">
            ↓{{ behind }}
          </span>
        </template>
      </Button>
    </div>
    <p
      v-if="upstream"
      class="m-0 truncate pl-5 font-[family-name:var(--font-mono)] text-[10px] text-[var(--color-dim)]"
      :title="upstream"
    >
      {{ upstream }}
    </p>
    <a
      v-if="pullRequest"
      class="m-0 flex min-w-0 items-center gap-1 pl-5 text-[10px] text-[var(--color-link)] hover:underline"
      :href="pullRequest.url"
      :title="pullRequest.title"
      target="_blank"
      rel="noreferrer"
      @click.prevent.stop="openAppLink(pullRequest.url)"
    >
      <ExternalLink class="size-3 flex-none" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate">
        PR #{{ pullRequest.number }} · {{ pullRequest.title }}
      </span>
    </a>
  </section>
</template>
