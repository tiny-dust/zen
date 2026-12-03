<script setup lang="ts">
import { storeToRefs } from "pinia";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import {
  emptyDiscussionDraft,
  validateDiscussionDraft,
} from "@/components/session/discussion-draft";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useExpertsStore } from "@/stores/experts";

import {
  DISCUSSION_MAX_MEMBERS,
  DISCUSSION_MAX_ROUNDS,
  DISCUSSION_MIN_MEMBERS,
  DISCUSSION_MIN_ROUNDS,
  DISCUSSION_TOPIC_MAX_CHARS,
  type Discussion,
} from "@zen/shared";

import type { DiscussionDraft, DiscussionDraftError } from "@/components/session/discussion-draft";

/**
 * 发起讨论：议题 + 成员多选（含主持人）+ 轮次。
 * 只从「已启用专家」里选人；校验失败不发请求，主进程错误原样展示。
 */
const props = defineProps<{ open: boolean; sessionId: string }>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  created: [discussion: Discussion];
}>();

const { t } = useI18n();
const expertsStore = useExpertsStore();
const { enabled: experts } = storeToRefs(expertsStore);

const roundsOptions = Array.from(
  { length: DISCUSSION_MAX_ROUNDS - DISCUSSION_MIN_ROUNDS + 1 },
  (_, index) => DISCUSSION_MIN_ROUNDS + index,
);

const draft = ref<DiscussionDraft>(emptyDiscussionDraft());
const formError = ref("");
const submitting = ref(false);

const topicLength = computed(() => [...draft.value.topic.trim()].length);

watch(
  () => props.open,
  (open) => {
    if (!open) {
      return;
    }
    draft.value = emptyDiscussionDraft();
    formError.value = "";
    void expertsStore.load();
  },
  { immediate: true },
);

function errorMessage(code: DiscussionDraftError): string {
  switch (code) {
    case "topic":
      return t("shell.discussion.form.errTopic");
    case "topicTooLong":
      return t("shell.discussion.form.errTopicTooLong", { max: DISCUSSION_TOPIC_MAX_CHARS });
    case "membersDuplicate":
      return t("shell.discussion.form.errMembersDuplicate");
    case "membersTooFew":
      return t("shell.discussion.form.errMembersTooFew", {
        min: DISCUSSION_MIN_MEMBERS,
        count: draft.value.memberIds.length,
      });
    case "membersTooMany":
      return t("shell.discussion.form.errMembersTooMany", {
        max: DISCUSSION_MAX_MEMBERS,
        count: draft.value.memberIds.length,
      });
    case "hostMissing":
      return t("shell.discussion.form.errHostMissing");
    case "hostNotMember":
      return t("shell.discussion.form.errHostNotMember");
    case "rounds":
      return t("shell.discussion.form.errRounds", {
        min: DISCUSSION_MIN_ROUNDS,
        max: DISCUSSION_MAX_ROUNDS,
      });
    default:
      return "";
  }
}

function isMember(id: string): boolean {
  return draft.value.memberIds.includes(id);
}

/** 选中即追加并自动指定首位成员为主持人；取消主持人本身则顺延到剩余成员 */
function toggleMember(id: string) {
  if (isMember(id)) {
    draft.value.memberIds = draft.value.memberIds.filter((item) => item !== id);
    if (draft.value.hostId === id) {
      draft.value.hostId = draft.value.memberIds[0] ?? "";
    }
    return;
  }
  draft.value.memberIds = [...draft.value.memberIds, id];
  if (!draft.value.hostId) {
    draft.value.hostId = id;
  }
}

function setHost(id: string) {
  if (isMember(id)) {
    draft.value.hostId = id;
  }
}

async function submit() {
  if (submitting.value) {
    return;
  }
  const invalid = validateDiscussionDraft(draft.value);
  if (invalid) {
    formError.value = errorMessage(invalid);
    return;
  }
  const bridge = window.zen?.discussions;
  if (!bridge) {
    formError.value = t("shell.discussion.unavailable");
    return;
  }
  submitting.value = true;
  formError.value = "";
  try {
    const created = await bridge.create({
      sessionId: props.sessionId,
      topic: draft.value.topic.trim(),
      memberIds: [...draft.value.memberIds],
      hostId: draft.value.hostId,
      rounds: draft.value.rounds,
    });
    emit("created", created);
    emit("update:open", false);
  } catch (err) {
    // 主进程错误（含并发闸门「本会话已有讨论进行中」）原样展示，表单内容保留
    formError.value = t("shell.discussion.form.failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="(next) => emit('update:open', next)">
    <DialogContent
      class="flex max-h-[min(720px,calc(100vh-64px))] w-[min(560px,calc(100vw-32px))] flex-col gap-3"
    >
      <DialogHeader class="gap-1">
        <DialogTitle>{{ t("shell.discussion.form.title") }}</DialogTitle>
        <DialogDescription class="text-[12px]">
          {{ t("shell.discussion.form.desc") }}
        </DialogDescription>
      </DialogHeader>

      <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        <div class="flex flex-col gap-1">
          <div class="flex items-center justify-between gap-2">
            <Label class="text-[12px] font-normal" for="discussion-topic">
              {{ t("shell.discussion.form.topicLabel") }}
            </Label>
            <span class="text-[10px] tabular-nums text-[var(--color-dim)]">
              {{ t("shell.discussion.form.topicCount", { count: topicLength, max: DISCUSSION_TOPIC_MAX_CHARS }) }}
            </span>
          </div>
          <Textarea
            id="discussion-topic"
            v-model="draft.topic"
            :maxlength="DISCUSSION_TOPIC_MAX_CHARS"
            class="min-h-[96px] resize-y text-[12px] leading-relaxed break-words"
            :placeholder="t('shell.discussion.form.topicPlaceholder')"
          />
        </div>

        <div class="flex flex-col gap-1">
          <div class="flex items-center justify-between gap-2">
            <Label class="text-[12px] font-normal">{{ t("shell.discussion.form.membersLabel") }}</Label>
            <span class="text-[10px] tabular-nums text-[var(--color-dim)]">
              {{
                t("shell.discussion.form.membersCount", {
                  count: draft.memberIds.length,
                  max: DISCUSSION_MAX_MEMBERS,
                })
              }}
            </span>
          </div>
          <p v-if="!experts.length" class="m-0 text-[11px] text-[var(--color-mut)]">
            {{ t("shell.discussion.form.membersEmpty") }}
          </p>
          <div
            v-else
            class="flex max-h-[220px] min-h-0 flex-col gap-0.5 overflow-y-auto rounded-[var(--radius-md)] border border-[var(--color-line)] p-1 [scrollbar-width:thin]"
          >
            <div
              v-for="expert in experts"
              :key="expert.id"
              class="flex items-center gap-2 rounded-[var(--radius-sm)] px-1.5 py-1 hover:bg-[var(--color-menu-hover)]"
            >
              <Checkbox
                :id="`discussion-member-${expert.id}`"
                :model-value="isMember(expert.id)"
                :disabled="!isMember(expert.id) && draft.memberIds.length >= DISCUSSION_MAX_MEMBERS"
                @update:model-value="toggleMember(expert.id)"
              />
              <Label
                :for="`discussion-member-${expert.id}`"
                class="min-w-0 flex-1 cursor-pointer truncate text-[12px] font-normal text-[var(--color-txt)]"
                :title="expert.name"
              >
                {{ expert.name }}
              </Label>
              <span
                class="min-w-0 max-w-[40%] flex-none truncate text-right text-[11px] text-[var(--color-mut)]"
                :title="expert.scope"
              >
                {{ expert.scope }}
              </span>
              <Button
                variant="ghost"
                size="sm"
                class="h-6 flex-none px-1.5 text-[10px] font-normal"
                :class="
                  draft.hostId === expert.id
                    ? 'bg-[var(--color-menu-active)] text-[var(--color-accent)]'
                    : 'text-[var(--color-dim)] hover:text-[var(--color-txt)]'
                "
                :disabled="!isMember(expert.id)"
                :aria-pressed="draft.hostId === expert.id"
                :aria-label="t('shell.discussion.form.setHost', { name: expert.name })"
                @click="setHost(expert.id)"
              >
                {{ t("shell.discussion.form.hostTag") }}
              </Button>
            </div>
          </div>
        </div>

        <div class="flex flex-col gap-1">
          <Label class="text-[12px] font-normal">{{ t("shell.discussion.form.roundsLabel") }}</Label>
          <div class="flex items-center gap-1">
            <Button
              v-for="value in roundsOptions"
              :key="value"
              variant="ghost"
              size="sm"
              class="h-6 px-2 text-[11px] font-normal"
              :class="
                draft.rounds === value
                  ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
                  : 'text-[var(--color-mut)] hover:text-[var(--color-txt)]'
              "
              :aria-pressed="draft.rounds === value"
              :aria-label="t('shell.discussion.form.roundOption', { n: value })"
              @click="draft.rounds = value"
            >
              {{ t("shell.discussion.form.roundOption", { n: value }) }}
            </Button>
          </div>
        </div>
      </div>

      <p v-if="formError" class="m-0 break-words text-[11px] text-[var(--color-err)]" role="alert">
        {{ formError }}
      </p>

      <DialogFooter class="gap-2">
        <Button variant="ghost" size="sm" :disabled="submitting" @click="emit('update:open', false)">
          {{ t("shell.discussion.form.cancel") }}
        </Button>
        <Button size="sm" :disabled="submitting" data-testid="discussion-submit" @click="submit">
          {{ submitting ? t("shell.discussion.form.submitting") : t("shell.discussion.form.submit") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
