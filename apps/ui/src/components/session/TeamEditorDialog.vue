<script setup lang="ts">
import { storeToRefs } from "pinia";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import {
  emptyTeamDraft,
  teamDraftOf,
  teamDraftToTeam,
  validateTeamDraft,
} from "@/components/session/team-draft";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useExpertsStore } from "@/stores/experts";
import { useTeamsStore } from "@/stores/teams";

import { TEAM_MAX_MEMBERS, TEAM_MIN_MEMBERS, type ExpertTeam } from "@zen/shared";

import type { TeamDraft, TeamDraftError } from "@/components/session/team-draft";

/**
 * 团队编辑器：名称 + 描述 + 成员多选 + 团队指令。
 * 只写团队配置，不改专家；保存失败保留输入并原样展示主进程错误。
 */
const props = withDefaults(
  defineProps<{
    open: boolean;
    /** null = 新建 */
    team?: ExpertTeam | null;
  }>(),
  { team: null },
);

const emit = defineEmits<{
  "update:open": [value: boolean];
  saved: [];
}>();

const { t } = useI18n();
const expertsStore = useExpertsStore();
const teamsStore = useTeamsStore();
const { experts } = storeToRefs(expertsStore);

const NAME_MAX = 40;
const DESCRIPTION_MAX = 200;
const INSTRUCTIONS_MAX = 2000;

const draft = ref<TeamDraft>(emptyTeamDraft());
const formError = ref("");
const submitting = ref(false);
const editing = computed(() => Boolean(props.team));

watch(
  () => [props.open, props.team] as const,
  ([open]) => {
    if (!open) {
      return;
    }
    draft.value = props.team ? teamDraftOf(props.team) : emptyTeamDraft();
    formError.value = "";
    void expertsStore.load();
  },
  { immediate: true },
);

function errorMessage(code: TeamDraftError): string {
  switch (code) {
    case "name":
      return t("shell.teamForm.requiredName");
    case "membersDuplicate":
      return t("shell.teamForm.membersDuplicate");
    case "membersTooFew":
      return t("shell.teamForm.membersTooFew", { minCount: TEAM_MIN_MEMBERS, count: draft.value.memberIds.length });
    case "membersTooMany":
      return t("shell.teamForm.membersTooMany", { maxCount: TEAM_MAX_MEMBERS, count: draft.value.memberIds.length });
    default:
      return "";
  }
}

function isMember(id: string): boolean {
  return draft.value.memberIds.includes(id);
}

/** 选中即追加、再点移除；满员后禁用未选中的复选框 */
function toggleMember(id: string) {
  draft.value.memberIds = isMember(id)
    ? draft.value.memberIds.filter((item) => item !== id)
    : [...draft.value.memberIds, id];
}

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `team-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function submit() {
  if (submitting.value) {
    return;
  }
  const invalid = validateTeamDraft(draft.value);
  if (invalid) {
    formError.value = errorMessage(invalid);
    return;
  }
  submitting.value = true;
  formError.value = "";
  try {
    await teamsStore.save(
      teamDraftToTeam(draft.value, draft.value.id || newId(), Date.now()),
    );
    emit("saved");
    emit("update:open", false);
  } catch (err) {
    // 保存失败保留表单内容，用户改完可重试
    formError.value = t("shell.teamForm.saveFailed", {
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
        <DialogTitle>
          {{ editing ? t("shell.teamForm.editTitle") : t("shell.teamForm.addTitle") }}
        </DialogTitle>
        <DialogDescription class="text-[12px]">{{ t("shell.teamForm.desc") }}</DialogDescription>
      </DialogHeader>

      <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        <div class="flex flex-col gap-1">
          <Label class="text-[12px] font-normal" for="team-name">
            {{ t("shell.teamForm.nameLabel") }}
          </Label>
          <Input
            id="team-name"
            v-model="draft.name"
            :maxlength="NAME_MAX"
            class="h-8 text-[12px]"
            :placeholder="t('shell.teamForm.namePlaceholder')"
          />
        </div>

        <div class="flex flex-col gap-1">
          <Label class="text-[12px] font-normal" for="team-description">
            {{ t("shell.teamForm.descriptionLabel") }}
          </Label>
          <Input
            id="team-description"
            v-model="draft.description"
            :maxlength="DESCRIPTION_MAX"
            class="h-8 text-[12px]"
            :placeholder="t('shell.teamForm.descriptionPlaceholder')"
          />
        </div>

        <div class="flex flex-col gap-1">
          <div class="flex items-center justify-between gap-2">
            <Label class="text-[12px] font-normal">{{ t("shell.teamForm.membersLabel") }}</Label>
            <span class="text-[10px] tabular-nums text-[var(--color-dim)]">
              {{ t("shell.teamForm.membersCount", { count: draft.memberIds.length, maxCount: TEAM_MAX_MEMBERS }) }}
            </span>
          </div>
          <p v-if="!experts.length" class="m-0 text-[11px] text-[var(--color-mut)]">
            {{ t("shell.teamForm.membersEmpty") }}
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
                :id="`team-member-${expert.id}`"
                :model-value="isMember(expert.id)"
                :disabled="!isMember(expert.id) && draft.memberIds.length >= TEAM_MAX_MEMBERS"
                @update:model-value="toggleMember(expert.id)"
              />
              <Label
                :for="`team-member-${expert.id}`"
                class="min-w-0 flex-1 cursor-pointer truncate text-[12px] font-normal text-[var(--color-txt)]"
                :title="expert.name"
              >
                {{ expert.name }}
              </Label>
              <span
                class="min-w-0 max-w-[45%] flex-none truncate text-right text-[11px] text-[var(--color-mut)]"
                :title="expert.scope"
              >
                {{ expert.scope }}
              </span>
            </div>
          </div>
        </div>

        <div class="flex flex-col gap-1">
          <Label class="text-[12px] font-normal" for="team-instructions">
            {{ t("shell.teamForm.instructionsLabel") }}
          </Label>
          <Textarea
            id="team-instructions"
            v-model="draft.instructions"
            :maxlength="INSTRUCTIONS_MAX"
            class="min-h-[88px] resize-y text-[12px] leading-relaxed break-words"
            :placeholder="t('shell.teamForm.instructionsPlaceholder')"
          />
        </div>
      </div>

      <p v-if="formError" class="m-0 break-words text-[11px] text-[var(--color-err)]" role="alert">
        {{ formError }}
      </p>

      <DialogFooter class="gap-2">
        <Button variant="ghost" size="sm" :disabled="submitting" @click="emit('update:open', false)">
          {{ t("shell.teamForm.cancel") }}
        </Button>
        <Button size="sm" :disabled="submitting" @click="submit">
          {{ submitting ? t("shell.teamForm.saving") : t("shell.teamForm.save") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
