<script setup lang="ts">
import { IconCopy as Copy, IconPencil as Pencil, IconPlus as Plus, IconTrash as Trash, IconUserCog as UserCog } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import SectionHeader from "@/components/settings/sections/SectionHeader.vue";
import { Button } from "@/components/ui/button";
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
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useExpertsStore } from "@/stores/experts";
import { useModelsStore } from "@/stores/models";

import type { ExpertProfile } from "@zen/shared";

/**
 * 专家：名称 + 适用任务 + 角色指令 + 可选模型。
 * 主 Agent 派发子任务时按「适用任务」自行选择；工具与权限始终继承当前会话。
 */
const { t } = useI18n();
const expertsStore = useExpertsStore();
const modelsStore = useModelsStore();
const { experts, templates, loading, error: loadError } = storeToRefs(expertsStore);
const { enabledModels } = storeToRefs(modelsStore);

/** 「继承会话模型」哨兵值：Select 的 value 只接受字符串 */
const INHERIT = "__inherit__";
const INSTRUCTIONS_MAX = 4000;

const dialogOpen = ref(false);
const templateOpen = ref(false);
const deleteTarget = ref<ExpertProfile | null>(null);
const submitting = ref(false);
const formError = ref("");
const actionError = ref("");

interface ExpertDraft {
  id: string;
  name: string;
  scope: string;
  instructions: string;
  model: { providerId: string; modelId: string } | null;
  enabled: boolean;
}

const draft = ref<ExpertDraft>(emptyDraft());
const editing = ref(false);

function emptyDraft(): ExpertDraft {
  return { id: "", name: "", scope: "", instructions: "", model: null, enabled: true };
}

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `expert-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function keyOf(model: { providerId: string; modelId: string } | null | undefined): string {
  return model ? JSON.stringify([model.providerId, model.modelId]) : INHERIT;
}

function modelLabel(expert: ExpertProfile): string {
  if (!expert.model) {
    return t("settings.agent.experts.modelInherit");
  }
  const found = modelsStore.findEnabledModel(expert.model.providerId, expert.model.modelId);
  return found
    ? t("settings.agent.experts.modelOption", {
        provider: found.provider.name,
        model: found.model.name,
      })
    : t("settings.agent.experts.modelUnavailable", { model: expert.model.modelId });
}

function modelMissing(expert: ExpertProfile): boolean {
  return Boolean(
    expert.model && !modelsStore.findEnabledModel(expert.model.providerId, expert.model.modelId),
  );
}

const modelOptions = computed(() =>
  enabledModels.value.map(({ provider, model }) => ({
    key: keyOf({ providerId: provider.id, modelId: model.id }),
    value: { providerId: provider.id, modelId: model.id },
    label: t("settings.agent.experts.modelOption", { provider: provider.name, model: model.name }),
  })),
);

const draftModelValue = computed(() => keyOf(draft.value.model));
const draftModelOptions = computed(() => {
  const current = draft.value.model;
  if (!current || modelOptions.value.some((item) => item.key === keyOf(current))) {
    return modelOptions.value;
  }
  return [
    ...modelOptions.value,
    {
      key: keyOf(current),
      value: current,
      label: t("settings.agent.experts.modelUnavailable", { model: current.modelId }),
    },
  ];
});

function onDraftModelChange(value: unknown) {
  if (value === INHERIT) {
    draft.value.model = null;
    return;
  }
  const found = draftModelOptions.value.find((item) => item.key === value);
  draft.value.model = found ? found.value : null;
}

function openNew() {
  draft.value = emptyDraft();
  editing.value = false;
  formError.value = "";
  dialogOpen.value = true;
}

function openEdit(expert: ExpertProfile) {
  draft.value = {
    id: expert.id,
    name: expert.name,
    scope: expert.scope,
    instructions: expert.instructions,
    model: expert.model ?? null,
    enabled: expert.enabled,
  };
  editing.value = true;
  formError.value = "";
  dialogOpen.value = true;
}

function nextList(row: ExpertProfile): ExpertProfile[] {
  const exists = experts.value.some((item) => item.id === row.id);
  return exists
    ? experts.value.map((item) => (item.id === row.id ? row : item))
    : [...experts.value, row];
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function submit() {
  if (submitting.value) {
    return;
  }
  const name = draft.value.name.trim();
  const scope = draft.value.scope.trim();
  if (!name) {
    formError.value = t("settings.agent.experts.requiredName");
    return;
  }
  if (!scope) {
    formError.value = t("settings.agent.experts.requiredScope");
    return;
  }
  if (draft.value.instructions.length > INSTRUCTIONS_MAX) {
    formError.value = t("settings.agent.experts.instructionsTooLong", { max: INSTRUCTIONS_MAX });
    return;
  }
  const row: ExpertProfile = {
    id: draft.value.id || newId(),
    name,
    scope,
    instructions: draft.value.instructions,
    model: draft.value.model,
    enabled: draft.value.enabled,
  };
  submitting.value = true;
  formError.value = "";
  try {
    await expertsStore.save(nextList(row));
    dialogOpen.value = false;
  } catch (err) {
    // 保存失败保留表单内容，用户改完可重试
    formError.value = t("settings.agent.experts.saveFailed", { error: messageOf(err) });
  } finally {
    submitting.value = false;
  }
}

async function toggleEnabled(expert: ExpertProfile, enabled: boolean) {
  actionError.value = "";
  try {
    await expertsStore.save(
      experts.value.map((item) => (item.id === expert.id ? { ...item, enabled } : item)),
    );
  } catch (err) {
    actionError.value = t("settings.agent.experts.toggleFailed", { error: messageOf(err) });
  }
}

async function confirmDelete() {
  const target = deleteTarget.value;
  if (!target || submitting.value) {
    return;
  }
  submitting.value = true;
  actionError.value = "";
  try {
    await expertsStore.save(experts.value.filter((item) => item.id !== target.id));
    deleteTarget.value = null;
  } catch (err) {
    actionError.value = t("settings.agent.experts.deleteFailed", { error: messageOf(err) });
  } finally {
    submitting.value = false;
  }
}

const templateError = ref("");

async function openTemplates() {
  templateError.value = "";
  actionError.value = "";
  templateOpen.value = true;
  await expertsStore.loadTemplates();
}

async function addFromTemplate(template: ExpertProfile) {
  if (submitting.value) {
    return;
  }
  const copy: ExpertProfile = {
    ...template,
    id: newId(),
    name: `${template.name}${t("settings.agent.experts.copySuffix")}`,
    enabled: true,
    model: template.model ?? null,
  };
  submitting.value = true;
  templateError.value = "";
  try {
    await expertsStore.save([...experts.value, copy]);
    templateOpen.value = false;
  } catch (err) {
    templateError.value = t("settings.agent.experts.saveFailed", { error: messageOf(err) });
  } finally {
    submitting.value = false;
  }
}

onMounted(() => {
  void expertsStore.load();
  // 模型名展示依赖已启用模型列表：与阶段模型设置同一数据源
  if (!modelsStore.providers.length) {
    void modelsStore.refresh();
  }
});

const instructionsCount = computed(() =>
  t("settings.agent.experts.instructionsCount", {
    count: draft.value.instructions.length,
    max: INSTRUCTIONS_MAX,
  }),
);
</script>

<template>
  <section id="set-agent-experts" class="flex scroll-mt-2 flex-col gap-3">
    <SectionHeader
      :icon="UserCog"
      :title="t('settings.agent.expertsTitle')"
      :desc="t('settings.agent.expertsDesc')"
    >
      <template #actions>
        <Button variant="outline" size="sm" class="gap-1 text-[12px]" @click="openTemplates">
          <Copy class="size-3.5" aria-hidden="true" />
          {{ t("settings.agent.experts.fromTemplate") }}
        </Button>
        <Button size="sm" class="gap-1 text-[12px]" @click="openNew">
          <Plus class="size-3.5" aria-hidden="true" />
          {{ t("settings.agent.experts.add") }}
        </Button>
      </template>
    </SectionHeader>

    <p v-if="loadError" class="m-0 break-words text-[11px] text-[var(--color-err)]" role="alert">
      {{ loadError }}
    </p>
    <p v-if="actionError" class="m-0 break-words text-[11px] text-[var(--color-err)]" role="alert">
      {{ actionError }}
    </p>

    <div class="overflow-hidden rounded-xl border border-[var(--color-line)] bg-[var(--color-set-card)]">
      <p v-if="!experts.length && !loading" class="m-0 px-3 py-3 text-[12px] text-[var(--color-mut)]">
        {{ t("settings.agent.experts.empty") }}
      </p>
      <div
        v-for="expert in experts"
        :key="expert.id"
        class="flex items-center gap-2.5 border-b border-[var(--color-line-soft)] px-3 py-2 last:border-b-0"
      >
        <div class="flex min-w-0 flex-1 flex-col gap-0.5">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="truncate text-[12px] font-medium text-[var(--color-txt-strong)]">
              {{ expert.name }}
            </span>
            <span
              v-if="!expert.enabled"
              class="flex-none rounded-full bg-[var(--color-chip-bg)] px-1.5 text-[10px] text-[var(--color-mut)]"
            >
              {{ t("settings.agent.experts.disabledTag") }}
            </span>
          </div>
          <span class="truncate text-[11px] text-[var(--color-mut)]" :title="expert.scope">
            {{ expert.scope }}
          </span>
        </div>

        <span
          class="min-w-0 max-w-[34%] flex-none truncate text-right text-[11px]"
          :class="modelMissing(expert) ? 'text-[var(--color-err)]' : 'text-[var(--color-dim)]'"
          :title="modelLabel(expert)"
        >
          {{ modelLabel(expert) }}
        </span>

        <Switch
          :model-value="expert.enabled"
          class="shrink-0"
          size="sm"
          :aria-label="t('settings.agent.experts.enabledAria', { name: expert.name })"
          @update:model-value="(value: boolean) => toggleEnabled(expert, value)"
        />

        <Button
          variant="ghost"
          size="icon-sm"
          class="shrink-0 text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]"
          :aria-label="t('settings.agent.experts.editAria', { name: expert.name })"
          @click="openEdit(expert)"
        >
          <Pencil class="size-3.5" aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          class="shrink-0 text-[var(--color-mut)] hover:text-[var(--color-danger-fg)]"
          :aria-label="t('settings.agent.experts.deleteAria', { name: expert.name })"
          @click="deleteTarget = expert"
        >
          <Trash class="size-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>

    <!-- 编辑 / 新增 -->
    <Dialog :open="dialogOpen" @update:open="dialogOpen = $event">
      <DialogContent
        data-large-panel="true"
        class="flex max-h-[min(780px,calc(100vh-64px))] w-[min(840px,calc(100vw-32px))] flex-col gap-0 overflow-hidden p-0"
      >
        <DialogHeader class="shrink-0 gap-1 border-b border-[var(--color-line-soft)] px-4 py-3 pr-12">
          <DialogTitle>
            {{ editing ? t("settings.agent.experts.editTitle") : t("settings.agent.experts.addTitle") }}
          </DialogTitle>
          <DialogDescription class="text-[12px]">
            {{ t("settings.agent.experts.formDesc") }}
          </DialogDescription>
        </DialogHeader>

        <div class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-3">
          <div class="field-row flex-wrap items-center gap-x-3 gap-y-1.5 sm:flex-nowrap">
            <Label class="field-row-label font-normal" for="expert-name">
              {{ t("settings.agent.experts.nameLabel") }}
            </Label>
            <Input
              id="expert-name"
              v-model="draft.name"
              class="h-8 flex-1 text-[12px]"
              :placeholder="t('settings.agent.experts.namePlaceholder')"
            />
          </div>

          <div class="field-row flex-wrap items-center gap-x-3 gap-y-1.5 sm:flex-nowrap">
            <Label class="field-row-label font-normal" for="expert-scope">
              {{ t("settings.agent.experts.scopeLabel") }}
            </Label>
            <Input
              id="expert-scope"
              v-model="draft.scope"
              class="h-8 flex-1 text-[12px]"
              :placeholder="t('settings.agent.experts.scopePlaceholder')"
            />
          </div>

          <div class="field-row flex-wrap items-start gap-x-3 gap-y-1.5 sm:flex-nowrap">
            <Label class="field-row-label pt-1 font-normal" for="expert-model">
              {{ t("settings.agent.experts.modelLabel") }}
            </Label>
            <Select :model-value="draftModelValue" @update:model-value="onDraftModelChange">
              <SelectTrigger id="expert-model" size="sm" class="h-8 min-w-0 flex-1 text-[12px]">
                <SelectValue :placeholder="t('settings.agent.experts.modelInherit')" />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem :value="INHERIT">
                    {{ t("settings.agent.experts.modelInherit") }}
                  </SelectItem>
                  <SelectItem v-for="item in draftModelOptions" :key="item.key" :value="item.key">
                    {{ item.label }}
                  </SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          <div class="field-row flex-wrap items-center gap-x-3 gap-y-1.5 sm:flex-nowrap">
            <Label class="field-row-label font-normal" for="expert-enabled">
              {{ t("settings.agent.experts.enabledLabel") }}
            </Label>
            <Switch
              id="expert-enabled"
              :model-value="draft.enabled"
              size="sm"
              @update:model-value="(value: boolean) => (draft.enabled = value)"
            />
          </div>
        </div>

        <div class="flex min-h-0 flex-1 flex-col gap-1 px-4 pb-2">
          <div class="flex items-center justify-between gap-2">
            <Label class="text-[12px] font-normal" for="expert-instructions">
              {{ t("settings.agent.experts.instructionsLabel") }}
            </Label>
            <span class="text-[10px] tabular-nums text-[var(--color-dim)]">{{ instructionsCount }}</span>
          </div>
          <Textarea
            id="expert-instructions"
            v-model="draft.instructions"
            :maxlength="INSTRUCTIONS_MAX"
            class="min-h-[220px] flex-1 resize-y text-[12.5px] leading-relaxed break-words"
            :placeholder="t('settings.agent.experts.instructionsPlaceholder')"
          />
          <p class="m-0 text-[11px] break-words text-[var(--color-dim)]">
            {{ t("settings.agent.experts.instructionsHint") }}
          </p>
        </div>

        <p
          v-if="formError"
          class="m-0 shrink-0 break-words px-4 pb-1 text-[11px] text-[var(--color-err)]"
          role="alert"
        >
          {{ formError }}
        </p>

        <DialogFooter class="shrink-0 gap-2 border-t border-[var(--color-line-soft)] px-4 py-3">
          <Button variant="ghost" size="sm" :disabled="submitting" @click="dialogOpen = false">
            {{ t("settings.agent.experts.cancel") }}
          </Button>
          <Button size="sm" :disabled="submitting" @click="submit">
            {{ submitting ? t("settings.agent.experts.saving") : t("settings.agent.experts.save") }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- 从模板添加 -->
    <Dialog :open="templateOpen" @update:open="templateOpen = $event">
      <DialogContent
        class="flex max-h-[min(680px,calc(100vh-64px))] w-[min(560px,calc(100vw-32px))] flex-col gap-3"
      >
        <DialogHeader>
          <DialogTitle>{{ t("settings.agent.experts.templateTitle") }}</DialogTitle>
          <DialogDescription class="text-[12px]">
            {{ t("settings.agent.experts.templateDesc") }}
          </DialogDescription>
        </DialogHeader>

        <p v-if="!templates.length" class="m-0 text-[12px] text-[var(--color-mut)]">
          {{ t("settings.agent.experts.templateEmpty") }}
        </p>
        <div v-else class="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
          <Button
            v-for="template in templates"
            :key="template.id"
            variant="ghost"
            class="h-auto w-full flex-col items-start gap-0.5 rounded-[var(--radius-md)] px-2 py-2 text-left font-normal hover:bg-[var(--color-menu-hover)]"
            :disabled="submitting"
            @click="addFromTemplate(template)"
          >
            <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">
              {{ template.name }}
            </span>
            <span class="line-clamp-3 text-[11px] break-words text-[var(--color-mut)]">
              {{ template.scope }}
            </span>
          </Button>
        </div>

        <p v-if="templateError" class="m-0 break-words text-[11px] text-[var(--color-err)]" role="alert">
          {{ templateError }}
        </p>

        <DialogFooter>
          <Button variant="ghost" size="sm" @click="templateOpen = false">
            {{ t("settings.agent.experts.cancel") }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- 删除确认 -->
    <Dialog :open="Boolean(deleteTarget)" @update:open="(open) => !open && (deleteTarget = null)">
      <DialogContent class="flex w-[min(420px,calc(100vw-32px))] flex-col gap-3">
        <DialogHeader>
          <DialogTitle>{{ t("settings.agent.experts.deleteTitle") }}</DialogTitle>
          <DialogDescription class="break-words text-[12px]">
            {{ t("settings.agent.experts.deleteDesc", { name: deleteTarget?.name ?? "" }) }}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" size="sm" :disabled="submitting" @click="deleteTarget = null">
            {{ t("settings.agent.experts.cancel") }}
          </Button>
          <Button variant="destructive" size="sm" :disabled="submitting" @click="confirmDelete">
            {{ t("settings.agent.experts.deleteConfirm") }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
</template>
