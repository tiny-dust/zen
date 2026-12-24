<script setup lang="ts">
import { Button } from "@/components/ui/button";
import { IconExternalLink as ExternalLink } from "@tabler/icons-vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import BranchPicker from "@/components/session/BranchPicker.vue";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { openAppLink } from "@/lib/open-link";
import { useGitStore } from "@/stores/git";

const emit = defineEmits<{ showChanges: [] }>();
const { t } = useI18n();
const gitStore = useGitStore();

const branchOpen = ref(false);
const branch = computed(() => gitStore.status?.branch ?? "");
const changes = computed(() => gitStore.files.length);
const ahead = computed(() => gitStore.status?.ahead ?? 0);
const behind = computed(() => gitStore.status?.behind ?? 0);
const hasUpstream = computed(
  () => gitStore.status?.ahead !== undefined || gitStore.status?.behind !== undefined,
);

const upstream = computed(() => {
  if (!hasUpstream.value || !branch.value) return "";
  const upstreamName = gitStore.branches.local.find((item) => item.name === branch.value)?.upstream;
  if (upstreamName) return upstreamName;
  const match = gitStore.branches.remote.find(
    (item) => item.remote && item.name === `${item.remote}/${branch.value}`,
  );
  return match?.name ?? "";
});

const pullRequest = computed(() => gitStore.pullRequest);
</script>

<template>
  <div class="repo-identity">
    <div class="repo-title-group">
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="var(--color-accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 12 14H4a1.5 1.5 0 0 1-1.5-1.5v-9Z"/>
        <path d="M6 5.5h4M6 8h4M6 10.5h2.5"/>
      </svg>
      <span class="active-repo-name truncate" :title="gitStore.selectedRepositoryPath">
        {{ gitStore.selectedRepositoryPath.split(/[\\/]/).filter(Boolean).pop() || t('panels.gitRepositories') }}
      </span>

      <!-- 未选择工作区或单测无 cwd 时显示静态分支标签；有 cwd 时显示交互切换按钮 -->
      <span v-if="!gitStore.cwd()" class="branch-switcher-btn disabled opacity-75">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="var(--color-accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="5" cy="4" r="1.75"/><circle cx="5" cy="12" r="1.75"/><circle cx="11.5" cy="6" r="1.75"/>
          <path d="M5 5.75v4.5M11.5 7.75c0 2-6.5 1.25-6.5 3.25"/>
        </svg>
        <span class="mono truncate">{{ branch || t('panels.unknownGitBranch') }}</span>
      </span>

      <Popover v-else v-model:open="branchOpen">
        <PopoverTrigger as-child>
          <Button variant="bare"
            type="button"
            class="branch-switcher-btn"
            :disabled="gitStore.mutationBusy"
            :title="branch"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="var(--color-accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="5" cy="4" r="1.75"/><circle cx="5" cy="12" r="1.75"/><circle cx="11.5" cy="6" r="1.75"/>
              <path d="M5 5.75v4.5M11.5 7.75c0 2-6.5 1.25-6.5 3.25"/>
            </svg>
            <span class="mono truncate">{{ branch || t('panels.unknownGitBranch') }}</span>
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
              <path d="m4 6 4 4 4-4"/>
            </svg>
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" class="w-auto border-0 bg-transparent p-0 shadow-none ring-0">
          <BranchPicker @close="branchOpen = false" />
        </PopoverContent>
      </Popover>

      <Button variant="bare"
        type="button"
        class="changes-trigger-btn"
        :disabled="!changes"
        :aria-label="t('panels.showChanges')"
        :title="t('panels.showChanges')"
        @click="emit('showChanges')"
      >
        <span class="mono">{{ t("panels.changesCount", { n: changes }) }}</span>
      </Button>
    </div>

    <div v-if="upstream || ahead || behind" class="upstream-tag">
      <span v-if="upstream" :title="upstream" class="mono truncate max-w-[120px]">{{ upstream }}</span>
      <span
        v-if="ahead > 0 || behind > 0"
        class="sync-chip tabular"
      >
        {{ `${ahead > 0 ? '↑' + ahead : ''} ${behind > 0 ? '↓' + behind : ''}`.trim() }}
      </span>
    </div>

    <a
      v-if="pullRequest"
      class="upstream-tag hover:underline"
      :href="pullRequest.url"
      target="_blank"
      rel="noreferrer"
      @click.prevent.stop="openAppLink(pullRequest.url)"
    >
      <ExternalLink class="size-3" />
      <span>PR #{{ pullRequest.number }}</span>
    </a>
  </div>
</template>

<style scoped>
.repo-identity {
  flex-wrap: wrap;
  max-width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  position: relative;
  font-family: var(--font-sans);
}

.repo-title-group {
  max-width: 100%;
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.active-repo-name {
  max-width: calc(100% - 24px);
  font-size: 14px;
  font-weight: 600;
  color: var(--color-txt);
}

.branch-switcher-btn {
  min-width: 0;
  max-width: 100%;
  height: var(--control-h-sm);
  padding: 0 9px;
  border-radius: var(--radius-sm);
  background: var(--color-raise);
  border: 1px solid var(--color-line-strong);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--color-txt);
  transition: border-color 0.12s ease, background 0.12s ease;
  cursor: pointer;
}
.branch-switcher-btn:hover:not(:disabled) {
  background: var(--color-menu-hover);
  border-color: var(--color-accent);
}
.branch-switcher-btn:disabled,
.branch-switcher-btn.disabled {
  cursor: default;
}

.changes-trigger-btn {
  height: 22px;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--color-raise);
  border: 1px solid var(--color-line);
  font-size: 11px;
  color: var(--color-mut);
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}
.changes-trigger-btn:hover:not(:disabled) {
  background: var(--color-menu-hover);
  color: var(--color-txt);
}
.changes-trigger-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.upstream-tag {
  font-size: 12px;
  color: var(--color-dim);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.sync-chip {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  color: var(--color-accent);
}
/* 窄面板已有变更视图和计数。仓库和当前分支共用一行，完整名称仍可悬停查看。 */
@container inspector (max-width: 960px) {
  .changes-trigger-btn { display: none; }
  .repo-identity { gap: 4px 10px; }
  .repo-title-group { flex-wrap: nowrap; gap: 6px; }
  .active-repo-name { max-width: min(30cqi, 180px); flex-shrink: 0; }
  .branch-switcher-btn svg, .repo-title-group > svg { flex: none; }
  .branch-switcher-btn { padding-inline: 6px; }
}
</style>
