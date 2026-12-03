<script setup lang="ts">
import { IconArrowUpRight as ArrowUpRight, IconCheck as Check, IconInbox as Inbox } from "@tabler/icons-vue";
import { reactive } from "vue";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface RemoteAsk {
  askId: string;
  sessionId: string;
  sessionTitle?: string;
  question: string;
  options: string[];
  allowFreeText: boolean;
  multiple: boolean;
}

/** readOnly：只读设备能看问询内容与打开会话，但不出现回答入口。 */
const props = defineProps<{ asks: RemoteAsk[]; busy: boolean; readOnly?: boolean }>();

const emit = defineEmits<{
  answer: [payload: { askId: string; answer: string | string[] }];
  open: [sessionId: string];
}>();

const picked = reactive<Record<string, string[]>>({});
const replies = reactive<Record<string, string>>({});

function selectionOf(askId: string) {
  return picked[askId] ?? [];
}

function pickOption(ask: RemoteAsk, option: string) {
  if (props.busy) return;
  if (!ask.multiple) {
    emit("answer", { askId: ask.askId, answer: option });
    return;
  }
  const current = selectionOf(ask.askId);
  picked[ask.askId] = current.includes(option) ? current.filter((item) => item !== option) : [...current, option];
}

function submitSelection(ask: RemoteAsk) {
  const current = selectionOf(ask.askId);
  if (props.busy || !current.length) return;
  emit("answer", { askId: ask.askId, answer: [...current] });
}

function submitReply(ask: RemoteAsk) {
  const text = (replies[ask.askId] ?? "").trim();
  if (props.busy || !text) return;
  emit("answer", { askId: ask.askId, answer: text });
}
</script>

<template>
  <section class="remote-inbox" aria-label="待答问询">
    <div v-if="!asks.length" class="remote-inbox-empty-state" role="status">
      <span class="remote-inbox-empty-icon" aria-hidden="true"><Inbox /></span>
      <p class="remote-inbox-empty">暂无待答问询，Agent 提问时会出现在这里</p>
      <p class="remote-inbox-empty-hint">Agent 需要你选择方案或补充信息时，会在这里生成卡片；回答后卡片自动消失。</p>
    </div>
    <ul v-else class="remote-inbox-list">
      <li v-for="ask in asks" :key="ask.askId" class="remote-inbox-card">
        <div class="remote-inbox-head">
          <span class="remote-inbox-session">
            <span class="remote-inbox-session-dot" aria-hidden="true"></span>
            <span class="remote-inbox-session-name">{{ ask.sessionTitle || "未命名会话" }}</span>
          </span>
          <Button variant="ghost" size="sm" class="remote-inbox-open" @click="emit('open', ask.sessionId)">
            <span>打开会话</span>
            <ArrowUpRight aria-hidden="true" />
          </Button>
        </div>
        <p class="remote-inbox-question">{{ ask.question }}</p>
        <div v-if="props.readOnly && ask.options.length" class="remote-inbox-options">
          <span
            v-for="option in ask.options"
            :key="option"
            class="inline-flex min-h-9 max-w-full items-center rounded-full border border-[var(--color-line)] px-3 py-1 text-[13px] text-[var(--color-mut)]"
          >{{ option }}</span>
        </div>
        <div v-if="ask.options.length && !props.readOnly" class="remote-inbox-options">
          <Button
            v-for="option in ask.options"
            :key="option"
            variant="outline"
            size="sm"
            class="remote-inbox-option"
            :aria-pressed="ask.multiple ? selectionOf(ask.askId).includes(option) : undefined"
            :class="{ 'is-picked': ask.multiple && selectionOf(ask.askId).includes(option) }"
            :disabled="props.busy"
            @click="pickOption(ask, option)"
          >
            <span class="remote-inbox-option-text">{{ option }}</span>
            <Check v-if="ask.multiple && selectionOf(ask.askId).includes(option)" class="remote-inbox-option-check" aria-hidden="true" />
          </Button>
          <Button v-if="ask.multiple" size="sm" class="remote-inbox-submit" :disabled="props.busy || !selectionOf(ask.askId).length" @click="submitSelection(ask)">提交</Button>
        </div>
        <form v-if="ask.allowFreeText && !props.readOnly" class="remote-inbox-free" @submit.prevent="submitReply(ask)">
          <Input
            :model-value="replies[ask.askId] ?? ''"
            aria-label="回答"
            placeholder="输入你的回答…"
            :disabled="props.busy"
            enterkeyhint="send"
            @update:model-value="(value) => (replies[ask.askId] = String(value))"
          />
          <Button type="submit" size="sm" :disabled="props.busy || !(replies[ask.askId] ?? '').trim()">发送</Button>
        </form>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.remote-inbox { display: flex; flex-direction: column; width: 100%; max-width: 720px; margin: 0 auto; padding: 20px 18px calc(104px + env(safe-area-inset-bottom)); }
.remote-inbox-empty-state {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 240px;
  padding: 32px 18px;
  text-align: center;
}
.remote-inbox-empty-icon {
  display: grid;
  place-items: center;
  width: 56px;
  height: 56px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-shell);
  color: var(--color-dim);
}
.remote-inbox-empty-icon :deep(svg) { width: 26px; height: 26px; }
.remote-inbox-empty { margin: 0; color: var(--color-txt-strong); font-size: 14px; font-weight: 550; }
.remote-inbox-empty-hint { margin: 0; max-width: 300px; color: var(--color-mut); font-size: 12px; line-height: 1.6; }
.remote-inbox-list { display: flex; flex-direction: column; gap: 12px; margin: 0; padding: 0; list-style: none; }
.remote-inbox-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px 16px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-lg);
  background: var(--color-side);
}
.remote-inbox-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.remote-inbox-session { display: flex; align-items: center; gap: 6px; min-width: 0; color: var(--color-mut); font-size: 12px; font-weight: 600; }
.remote-inbox-session-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--color-accent); }
.remote-inbox-session-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.remote-inbox-open { flex: none; min-height: 48px; color: var(--color-mut); font-size: 12px; }
.remote-inbox-open:hover { color: var(--color-txt-strong); }
.remote-inbox-question {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
  overflow: hidden;
  margin: 0;
  color: var(--color-txt-strong);
  font-size: 15px;
  line-height: 1.6;
}
.remote-inbox-options { display: flex; flex-wrap: wrap; gap: 8px; }
.remote-inbox-option {
  height: auto;
  min-height: 48px;
  max-width: 100%;
  gap: 6px;
  padding: 8px 16px;
  border-radius: 999px;
  text-align: left;
  white-space: normal;
}
.remote-inbox-option-text { min-width: 0; }
.remote-inbox-option-check { flex: none; color: var(--color-accent); }
.remote-inbox-option.is-picked {
  border-color: var(--color-accent);
  background: var(--color-menu-active);
  color: var(--color-accent);
}
.remote-inbox-submit { min-height: 48px; }
.remote-inbox-free { display: flex; gap: 8px; }
.remote-inbox-free :deep([data-slot="input"]) { min-height: 48px; }
.remote-inbox-free :deep([data-slot="button"]) { min-height: 48px; }
</style>
