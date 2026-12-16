<script setup lang="ts">
import { onBeforeUnmount, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { IconX as X } from "@tabler/icons-vue";

import { Button } from "@/components/ui/button";
import { channelActivity } from "./useChannelActivity";

/**
 * 顶部渠道浮层：飞书入站群消息提示（渠道 + 群名 + 消息摘要）。
 * 无事件时不渲染任何内容；Slack / 钉钉没有入站事件源，因此不提供对应卡片。
 */
const { t } = useI18n();
const { items, dismiss, dismissAll } = channelActivity;

let detach: (() => void) | undefined;

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && items.value.length) {
    dismissAll();
  }
}

onMounted(() => {
  detach = window.vela?.lark?.onChannelMessage?.(channelActivity.push);
  window.addEventListener("keydown", onKeydown);
});

onBeforeUnmount(() => {
  detach?.();
  window.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <div
    v-if="items.length"
    class="pointer-events-none fixed inset-x-0 top-[calc(var(--titlebar-h)+8px)] z-[var(--z-toast)] flex flex-col items-center gap-2"
    role="status"
    aria-live="polite"
  >
    <TransitionGroup name="channel">
      <div
        v-for="item in items"
        :key="item.key"
        class="flex w-[340px] max-w-[calc(100vw-32px)] items-start gap-2.5 rounded-[var(--radius-lg)] border border-[var(--color-line-strong)] bg-[var(--color-popover)] p-2.5 shadow-[var(--shadow-pop)]"
        :data-channel="`lark:${item.chatId}`"
      >
        <span
          class="mt-0.5 grid size-[18px] flex-none place-items-center rounded-[var(--radius-xs)] bg-[var(--brand-lark)] text-[10px] font-semibold leading-none text-white"
          aria-hidden="true"
        >
          飞
        </span>
        <div class="min-w-0 flex-1">
          <div class="flex items-baseline gap-1 text-[11px]">
            <span class="font-medium text-[var(--color-txt)]">{{ t("channel.lark") }}</span>
            <template v-if="item.chatName">
              <span class="text-[var(--color-dim)]" aria-hidden="true">·</span>
              <span class="min-w-0 truncate text-[var(--color-mut)]">{{ item.chatName }}</span>
            </template>
          </div>
          <p class="mt-0.5 truncate text-[12px] leading-5 text-[var(--color-txt)]">
            {{ item.text }}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon-xs"
          class="pointer-events-auto -mr-0.5 -mt-0.5 flex-none"
          :aria-label="t('channel.dismiss')"
          @click="dismiss(item.key)"
        >
          <X />
        </Button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.channel-enter-active,
.channel-leave-active {
  transition:
    opacity var(--motion-base) var(--ease-enter),
    transform var(--motion-base) var(--ease-enter);
}

.channel-enter-from,
.channel-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}
</style>
