<script setup lang="ts">
import { IconArrowUp, IconGitBranch, IconGitCommit, IconGitFork } from "@tabler/icons-vue";
import { nextTick, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import type { SessionRepositoryChange } from "@vela/shared";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";

const props = defineProps<{ row: SessionRepositoryChange; disabled?: boolean }>();
const emit = defineEmits<{
  open: [];
  action: [action: "commit" | "push" | "checkout" | "handoff"];
}>();
const { t } = useI18n();
const open = ref(false);
const keyboard = ref(false);
const trigger = ref<InstanceType<typeof Button> | null>(null);
const actions = ref<HTMLElement | null>(null);
let closeTimer: ReturnType<typeof setTimeout> | undefined;

function keepOpen() {
  clearTimeout(closeTimer);
}

async function showActions(fromKeyboard = false) {
  keepOpen();
  if (props.disabled) return;
  keyboard.value = fromKeyboard;
  open.value = true;
  if (fromKeyboard) {
    await nextTick();
    actions.value?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }
}

function hideLater() {
  keepOpen();
  closeTimer = setTimeout(() => {
    if (!actions.value?.contains(document.activeElement)) open.value = false;
  }, 180);
}

function openRepository() {
  keepOpen();
  open.value = false;
  emit("open");
}

function choose(action: "commit" | "push" | "checkout" | "handoff") {
  keyboard.value = false;
  open.value = false;
  emit("action", action);
}

function restoreFocus(event: Event) {
  event.preventDefault();
  if (keyboard.value) trigger.value?.$el?.focus();
  keyboard.value = false;
}

onUnmounted(keepOpen);
</script>

<template>
  <Popover v-model:open="open">
    <PopoverAnchor as-child>
      <Button
        ref="trigger"
        variant="ghost"
        class="changes-pill h-auto w-full min-w-0 justify-between gap-2 rounded-[7px] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-[10px] py-[7px] text-left text-[12px] font-normal leading-4 hover:bg-[var(--color-side-hover)] dark:hover:bg-[var(--color-side-hover)]"
        :disabled="disabled"
        :title="row.executionPath + (row.binaryFiles ? ` · ${t('sessionEnvironment.binary', { count: row.binaryFiles })}` : '')"
        :data-repository="row.repositoryPath"
        aria-haspopup="dialog"
        :aria-expanded="open"
        @click="openRepository"
        @pointerenter="showActions()"
        @pointerleave="hideLater"
        @keydown.down.prevent="showActions(true)"
        @contextmenu.prevent="showActions(true)"
      >
        <span class="flex min-w-0 items-center gap-[6px] text-[12px] text-[var(--color-txt)]">
          <IconGitBranch class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
          <span class="min-w-0 truncate">
            <span class="font-[family-name:var(--font-mono)]">{{ row.name }}</span><span class="text-[var(--color-mut)]"> · {{ row.branch || "HEAD" }}</span>
          </span>
        </span>
        <span class="diff-nums flex flex-none items-center gap-[6px] font-[family-name:var(--font-mono)] text-[11.5px] font-semibold tabular-nums">
          <span class="text-[var(--color-add)]">+{{ row.additions }}</span>
          <span class="text-[var(--color-del)]">-{{ row.deletions }}</span>
        </span>
        <span v-if="row.binaryFiles" class="sr-only">{{ t("sessionEnvironment.binary", { count: row.binaryFiles }) }}</span>
      </Button>
    </PopoverAnchor>
    <PopoverContent
      align="start" side="left" :collision-padding="8"
      class="w-44 gap-0 p-1"
      :aria-label="row.name"
      @pointerenter="keepOpen" @pointerleave="hideLater"
      @open-auto-focus="!keyboard && $event.preventDefault()"
      @close-auto-focus="restoreFocus"
      @interact-outside="keyboard = false"
    >
      <div ref="actions" class="flex flex-col">
        <Button variant="ghost" class="h-8 justify-start gap-2 px-2 text-[12px] font-normal" :disabled="disabled || !!row.error || !row.files.length" @click="choose('commit')"><IconGitCommit class="size-3.5" />{{ t('sessionEnvironment.commit') }}</Button>
        <Button variant="ghost" class="h-8 justify-start gap-2 px-2 text-[12px] font-normal" :disabled="disabled || !!row.error" @click="choose('push')"><IconArrowUp class="size-3.5" />{{ t('sessionEnvironment.push') }}</Button>
        <Button variant="ghost" class="h-8 justify-start gap-2 px-2 text-[12px] font-normal" :disabled="disabled || !!row.error" @click="choose('checkout')"><IconGitBranch class="size-3.5" />{{ t('sessionEnvironment.checkout') }}</Button>
        <Button variant="ghost" class="h-8 justify-start gap-2 px-2 text-[12px] font-normal" :disabled="disabled || !!row.error" @click="choose('handoff')"><IconGitFork class="size-3.5" />{{ t('sessionEnvironment.handoff') }}</Button>
      </div>
    </PopoverContent>
  </Popover>
</template>
