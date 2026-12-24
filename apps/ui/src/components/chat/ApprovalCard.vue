<script setup lang="ts">
import { IconTool as Wrench } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import ApprovalActionBar from "@/components/agent/ApprovalActionBar.vue";
import { Card, CardContent } from "@/components/ui/card";
import { Tag } from "@/components/ui/tag";
import { useChatStore } from "@/stores/chat";

/**
 * 工具审批卡片：Agent 请求授权时固定在对话区顶部，支持
 * 批准 / 本会话全部允许（同类工具不再逐次确认）/ 拒绝。
 * 视觉走 --agent-approval 语义（与用户可选强调色解耦）。
 */
const { t } = useI18n();
const chatStore = useChatStore();

const approvalInputText = computed(() => {
  const input = chatStore.pendingApproval?.input;
  if (input == null) {
    return "";
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
});
</script>

<template>
  <Card
    v-if="chatStore.pendingApproval"
    class="gap-0 border-[color-mix(in_srgb,var(--agent-approval)_48%,transparent)] bg-[var(--color-composer-surface)] py-0 shadow-none [overflow-wrap:anywhere]"
    role="alertdialog"
    :aria-label="t('chat.approval.title')"
  >
    <CardContent class="p-2.5">
    <div class="flex items-start gap-2">
      <div
        class="grid size-6 flex-none place-items-center rounded-sm bg-[color-mix(in_srgb,var(--agent-approval)_14%,transparent)] text-[var(--agent-approval)]"
      >
        <Wrench :size="15" />
      </div>
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-1.5 text-[var(--color-txt-strong)]">
          <strong>{{ t("chat.approval.needsConfirmation") }}</strong>
          <Tag size="compact" variant="outline">{{ chatStore.pendingApproval.toolName }}</Tag>
        </div>
        <p class="m-0 mt-1 whitespace-pre-wrap text-[length:var(--font-size-xs)] leading-relaxed text-[var(--color-mut)]">
          {{ chatStore.pendingApproval.prompt }}
        </p>
        <pre
          v-if="approvalInputText"
          class="mt-2 max-h-40 overflow-auto rounded-sm bg-[var(--color-code-bg)] p-2.5 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] leading-normal whitespace-pre-wrap text-[var(--color-code-fg)]"
        >{{ approvalInputText }}</pre>
      </div>
    </div>
    <div class="mt-2 pl-8">
      <ApprovalActionBar
        @approve="chatStore.approve(true)"
        @trust="chatStore.approve(true, true)"
        @deny="chatStore.approve(false)"
      />
    </div>
    </CardContent>
  </Card>
</template>
