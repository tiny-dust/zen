<script setup lang="ts">
import { IconArrowUp as ArrowUp, IconPlaylistAdd as Queue, IconCheck as Check, IconFolder as Folder, IconLoader2 as LoaderCircle, IconMicrophone as Mic, IconPlayerPlay as Play, IconSparkles as Sparkles, IconSquare as Square, IconTerminal2 as Terminal, IconAlertTriangle as TriangleAlert, IconTool as Wrench, IconX as X, IconUsersGroup as UsersGroup } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from "vue";
import { useI18n } from "vue-i18n";

import ChatStarters from "@/components/chat/ChatStarters.vue";
import ComposerAttachments from "@/components/chat/ComposerAttachments.vue";
import ComposerActionsMenu, { type ComposerAction } from "@/components/chat/ComposerActionsMenu.vue";
import ReferenceIcon from "@/components/chat/ReferenceIcon.vue";
import { useBrowserStore } from "@/stores/browser";
import FileIcon from "@/components/files/FileIcon.vue";
import ComposerEditor from "@/components/chat/ComposerEditor.vue";
import AskUserCard from "@/components/chat/AskUserCard.vue";
import EffortSlider from "@/components/chat/EffortSlider.vue";
import ModelPicker from "@/components/chat/ModelPicker.vue";
import TeamCollaborationToggle from "@/components/chat/TeamCollaborationToggle.vue";
import PermissionPicker from "@/components/chat/PermissionPicker.vue";
import ContextUsagePicker from "@/components/chat/ContextUsagePicker.vue";
import QueuedMessages from "@/components/chat/QueuedMessages.vue";
import SkillPanelHost from "@/components/chat/SkillPanelHost.vue";
import SkillUsageTags from "@/components/chat/SkillUsageTags.vue";
import { Button } from "@/components/ui/button";
import FileInput from "@/components/ui/input/FileInput.vue";
import { Tag } from "@/components/ui/tag";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { useComposerFiles } from "@/composables/useComposerFiles";
import { useComposerTriggers } from "@/composables/useComposerTriggers";
import { useMediaQuery } from "@/composables/useMediaQuery";
import { useOverlayGeometry } from "@/composables/useOverlayGeometry";
import { useVoiceInput } from "@/composables/useSystemAbilities";
import { SLASH_COMMANDS, type SlashCommandId } from "@/lib/slash-commands";
import { useChatStore } from "@/stores/chat";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";
import { useAgentStore } from "@/stores/agent";
import { useSettingsStore } from "@/stores/settings";
import { useWorkspaceStore } from "@/stores/workspace";

import type { ReasoningEffort } from "@vela/shared";
import { PLAN_APPROVAL_MESSAGE } from "@vela/shared";

const { t } = useI18n();
const chatStore = useChatStore();
const {
  input,
  status,
  isRunning,
  isPreparing,
  isPaused,
  canSend,
  effort,
  attachments,
  elementMarks,
  sessionWorkspaceId,
  sessionMode,
  queuedMessages,
  editAnchorId,
  fastMode,
  fastModeAvailable,
} = storeToRefs(chatStore);
const { effectiveModel } = storeToRefs(chatStore);
const hasDraft = computed(() => !!input.value.trim() || attachments.value.length > 0);
const canQueue = computed(() => isRunning.value && !isPreparing.value && hasDraft.value);
const canSubmit = computed(() => !voiceActive.value && (canSend.value || canQueue.value));
// 推理档位跟随当前会话生效模型（会话级覆盖优先）
const selectedSupportsReasoning = computed(() =>
  Boolean(effectiveModel.value?.model.capabilities?.reasoning),
);
const selectedReasoningEfforts = computed<ReasoningEffort[]>(() => {
  const efforts = effectiveModel.value?.model.capabilities?.reasoningEfforts;
  if (efforts?.length) {
    return [...efforts];
  }
  if (effectiveModel.value?.model.capabilities?.reasoning) {
    return ["low", "medium", "high"];
  }
  return [];
});
const viewportCompact = useMediaQuery("(max-width: 1024px)");
const suggestionId = useId();
const triggerListEl = ref<HTMLElement | null>(null);
useOverlayGeometry(triggerListEl);
/** 底栏实际宽度：比视口更准——侧栏/右栏占用后 composer 变窄也要收成 icon */
const bottomBarEl = ref<HTMLElement | null>(null);
const bottomBarWidth = ref(0);
let barResizeObserver: ResizeObserver | null = null;

watch(
  bottomBarEl,
  (el) => {
    barResizeObserver?.disconnect();
    barResizeObserver = null;
    bottomBarWidth.value = el?.clientWidth ?? 0;
    if (!el || typeof ResizeObserver === "undefined") {
      return;
    }
    barResizeObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.clientWidth ?? 0;
      bottomBarWidth.value = width;
    });
    barResizeObserver.observe(el);
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  barResizeObserver?.disconnect();
  barResizeObserver = null;
});

/** 全文字底栏的最小内容宽度（实测约 630px：权限+团队+推理+双模型名+语音+发送）；
 * 低于此值一律收成 icon，否则 flex-nowrap 一行放不下会左右两组互相叠压变形。 */
const FULL_BAR_MIN_WIDTH = 700;

/** 小屏/窄底栏：带文字的控件一律只显示 icon */
const isCompactBar = computed(() => {
  if (viewportCompact.value) {
    return true;
  }
  return bottomBarWidth.value > 0 && bottomBarWidth.value < FULL_BAR_MIN_WIDTH;
});

/** 计划模式批准按钮：计划产出后（最后一条是 assistant）且空闲时显示 */
const showPlanApproval = computed(
  () =>
    sessionMode.value === "plan" &&
    !isRunning.value &&
    !isPaused.value &&
    chatStore.messages.at(-1)?.role === "assistant",
);

const allowedEfforts = computed(() => {
  const allowed = selectedReasoningEfforts.value as readonly ReasoningEffort[];
  return allowed.length
    ? allowed
    : (["minimal", "low", "medium", "high", "xhigh", "max"] as ReasoningEffort[]);
});

watch(selectedSupportsReasoning, (supports) => {
  if (!supports && effort.value !== "off") {
    effort.value = "off";
  }
});

// 模型切换后，当前档位若不在该模型配置的档位里，落到中间档
watch(allowedEfforts, (list) => {
  if (selectedSupportsReasoning.value && !list.includes(effort.value)) {
    effort.value = list[Math.floor(list.length / 2)] ?? "off";
  }
}, { immediate: true });

const editorRef = ref<InstanceType<typeof ComposerEditor> | null>(null);
/** 悬浮引用 token 时高亮上方对应的附件 chip */
const hoveredAttachmentId = ref<string | null>(null);

// 录音确认后只插入草稿。保留编辑器的选区、已有文字和附件，不自动发送。
const {
  supported: voiceSupported,
  phase: voicePhase,
  active: voiceActive,
  duration: voiceDuration,
  levels: voiceLevels,
  partialText: voicePartial,
  message: voiceMessage,
  permission: voicePermission,
  start: startVoice,
  finish: finishVoice,
  cancel: cancelVoice,
  openSettings: openVoiceSettings,
} = useVoiceInput((text) => {
  editorRef.value?.insertAtCaret(text);
  editorRef.value?.focus();
}, () => useWorkspaceStore().groups.find(group =>
  group.kind === "workspace" && group.id === sessionWorkspaceId.value,
)?.name);

watch([() => chatStore.sessionId, sessionWorkspaceId, () => useSettingsStore().settingsOpen],
  cancelVoice, { flush: "sync" });
onBeforeUnmount(cancelVoice);

let pickerDraft: string | null = null;

// 文件进入通道（选择/粘贴/拖放）与附件 objectURL 生命周期拆到 composable
const {
  dragging,
  fileInputEl,
  imageUrls,
  openFilePicker,
  onPickFiles,
  onPaste,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
} = useComposerFiles({
  attachments,
  onFilesAdded: (source) => {
    // Paste/drop already have an editing target; late IO must not steal another
    // control's focus or interrupt a composition that started while saving.
    if (source !== "picker") return;
    const unchanged = pickerDraft === input.value;
    pickerDraft = null;
    if (composing.value || !unchanged) return;
    editorRef.value?.focus();
    if (menuCaret.value !== null) editorRef.value?.setCaretSoon(menuCaret.value);
  },
});

const agentSettings = useAgentStore();
const permissions = useSettingsStore();
const needsComputerUse = computed(() => !agentSettings.settings.cuaEnabled && input.value.includes("](computer-use:"));

const triggers = useComposerTriggers({
  tabs: () => useBrowserStore().tabs ?? [],
  refreshTabs: () => { void useBrowserStore().syncStatus(); },
  selectTab: async id => {
    const browser = useBrowserStore();
    if (!await browser.selectTab(id)) return false;
    browser.ensurePanelVisible();
    return true;
  },
  caret: () => editorRef.value?.caretOffset() ?? 0,
  value: () => input.value,
  setValue: (next) => {
    input.value = next;
  },
  setCaret: (offset) => {
    editorRef.value?.setCaretSoon(offset);
  },
  focus: () => {
    editorRef.value?.focus();
  },
  rootPath: () => useWorkspaceStore().pathOf(sessionWorkspaceId.value),
  // 本会话上传过的文件（当前附件 + 历史消息附件）：@ 弹层置顶可搜
  uploadedFiles: () => chatStore.sessionUploadedFiles,
  registerUploaded: (file) => chatStore.registerAttachmentRef(file),
  onCommand: (id) => runSlashCommand(id),
});

watch([() => chatStore.sessionId, sessionWorkspaceId], triggers.close, { flush: "sync" });
watch([triggers.active, triggers.category, triggers.items], () => {
  const menu = triggerListEl.value;
  if (!menu) return;
  menu.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
}, { flush: "post" });

/** 输入法组字中：中文输入期间不把建议当占位，也不抢 Tab */
const composing = ref(false);

/** 当前会话待消费的建议文本（后端生成的一句话，仅作占位提示） */
const replySuggestionText = computed(() => chatStore.replySuggestion?.text ?? "");

/**
 * 是否把建议显示为 placeholder：除了「有建议」，还要求本轮确实适合接着输入——
 * 空闲、末条是助手回复、输入框为空、没有附件/元素标注/排队消息、没有待审批/提问、
 * @ / 菜单未开、没有在输入法组字。任一不满足就回落到普通 placeholder。
 */
const showReplySuggestion = computed(() => {
  if (!replySuggestionText.value) {
    return false;
  }
  if (status.value !== "idle") {
    return false;
  }
  if (input.value.length > 0) {
    return false;
  }
  if (attachments.value.length || elementMarks.value.length || queuedMessages.value.length) {
    return false;
  }
  if (chatStore.pendingApproval || chatStore.pendingAsks.length) {
    return false;
  }
  if (triggers.open.value || composing.value) {
    return false;
  }
  return chatStore.messages.at(-1)?.role === "assistant";
});

/** 运行中输入框不再禁用：发送即插入队列（当前任务结束后自动执行），占位文案说明当前行为 */
const composerPlaceholder = computed(() => {
  if (isRunning.value) {
    return t("chat.placeholderRunning");
  }
  // 建议文本同时是输入框的 placeholder 与可访问名称（ComposerEditor 的 aria-label 取该值）
  return showReplySuggestion.value ? replySuggestionText.value : t("composerSurface.placeholder");
});

/** 斜杠命令帮助弹窗：列出全部本地命令 */
const slashHelpOpen = ref(false);

/** 底栏三个面板：命令需要程序化打开它们自己的弹层 */
interface PickerHandle {
  openPanel: () => void;
}
const modelPickerRef = ref<PickerHandle | null>(null);
const contextPickerRef = ref<PickerHandle | null>(null);
const permissionPickerRef = ref<PickerHandle | null>(null);

/** 本地斜杠命令：只执行真实存在的动作（打开面板 / 新建对话 / 展示帮助） */
function runSlashCommand(id: SlashCommandId) {
  switch (id) {
    case "help":
      slashHelpOpen.value = true;
      break;
    case "clear":
      chatStore.newTask();
      break;
    case "status":
      // 只打开信息面板：toggleInfo 会反复开关，命令应表现为「显示」
      useLayoutStore().infoOpen = true;
      break;
    case "diff":
      useRightPanelStore().ensureTab("git");
      break;
    case "context":
      contextPickerRef.value?.openPanel();
      break;
    case "model":
      modelPickerRef.value?.openPanel();
      break;
    case "mode":
      // 权限命令打开独立面板，不占输入工具栏。
      permissionPickerRef.value?.openPanel();
      break;
  }
}

const menuCaret = ref<number | null>(null);
function rememberMenuCaret() { menuCaret.value = editorRef.value?.caretOffset() ?? input.value.length; }
async function onComposerAction(action: ComposerAction) {
  await nextTick();
  if (action === "file") { pickerDraft = input.value; openFilePicker(); return; }
  if (action === "context") { contextPickerRef.value?.openPanel(); return; }
  if (action === "permission") { permissionPickerRef.value?.openPanel(); return; }
  if (action === "help") { slashHelpOpen.value = true; return; }
  const prefix = action === "reference" ? "@" : action === "skill" ? "/" : "#";
  const offset = menuCaret.value ?? input.value.length;
  const space = offset > 0 && !/\s/.test(input.value.charAt(offset - 1)) ? " " : "";
  editorRef.value?.insertAtOffset(offset, space + prefix);
  await nextTick();
  triggers.evaluate();
}

/**
 * 计划批准：只把批准指令填进正文（可编辑、不发送、不直接批准），
 * 由用户自己按回车/点发送——文案与 main 侧判定同为 PLAN_APPROVAL_MESSAGE。
 * 指令必须落在正文开头：main 与 store 都按 `trim().startsWith(PLAN_APPROVAL_MESSAGE)` 判定，
 * 插到草稿中间（如「补充说明：批准执行」）手发时不会被识别为批准。
 * 正文已有该指令（开头或末尾，如「补充\n批准执行」）时不重复叠加。
 */
function fillPlanApproval() {
  const current = input.value;
  const alreadyFilled =
    current.trimStart().startsWith(PLAN_APPROVAL_MESSAGE) ||
    current.trimEnd().endsWith(PLAN_APPROVAL_MESSAGE);
  if (!alreadyFilled) {
    // 正文为空：直接填指令；有草稿：指令放最前面，草稿原样留在下方，不清空、不动附件
    input.value = current.trim()
      ? `${PLAN_APPROVAL_MESSAGE}\n${current}`
      : PLAN_APPROVAL_MESSAGE;
  }
  editorRef.value?.focus();
  // 光标落尾：不打乱草稿内容，用户可直接回车发送（或继续在末尾补充）
  editorRef.value?.setCaretSoon(input.value.length);
}

/** 只填入草稿，保留键盘焦点与发送决定。 */
function startDraft(prompt: string) {
  if (hasDraft.value || isRunning.value) return;
  input.value = prompt;
  void nextTick(() => {
    editorRef.value?.focus();
    editorRef.value?.setCaretSoon(prompt.length);
  });
}

/** 发送：`//xxx` 表示字面量文本，去掉一个斜杠再发，避免被当成命令 */
function sendMessage() {
  if (voiceActive.value) return;
  if (input.value.startsWith("//")) {
    input.value = input.value.slice(1);
  }
  void chatStore.send();
}

// 浏览器「标注」等：写入 composer 光标处
watch(
  () => chatStore.pendingComposerInsert,
  (item) => {
    if (!item?.text) {
      return;
    }
    editorRef.value?.insertAtCaret(item.text);
    editorRef.value?.focus();
    chatStore.pendingComposerInsert = null;
  },
  { deep: true },
);

function onModelValue(value: string) {
  input.value = value;
  // 开始键入（含语音/标注插入）即视为消费建议：占位提示不再回来
  if (value.trim()) {
    chatStore.consumeReplySuggestion();
  }
  triggers.evaluate();
}

/**
 * Tab 填入建议回复：只在建议正作为 placeholder 展示、编辑器聚焦且无选区时生效。
 * 命中后 preventDefault（不抢焦点导航），把建议写进正文（走 update:modelValue +
 * 草稿落盘）、作废该会话建议、光标置尾——不发送。
 */
function fillReplySuggestion(event: KeyboardEvent): void {
  if (!showReplySuggestion.value) {
    return;
  }
  if (document.activeElement !== event.currentTarget) {
    return;
  }
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) {
    return;
  }
  const text = replySuggestionText.value;
  event.preventDefault();
  onModelValue(text);
  editorRef.value?.focus();
  editorRef.value?.setCaretSoon(text.length);
}

function onKeydown(event: KeyboardEvent) {
  // 输入法尚未确认候选词时，Enter 与方向键属于输入法，不应选择引用或发送。
  if (event.isComposing || composing.value) {
    return;
  }
  if (triggers.onKeydown(event)) {
    return;
  }
  if (event.key === "Tab") {
    // Shift/Ctrl/Meta/Alt + Tab 保持原有键盘导航；普通 Tab 才可能是「填入建议」
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    fillReplySuggestion(event);
    return;
  }
  if (event.key !== "Enter") {
    return;
  }
  // Cmd/Ctrl+Enter：换行（与 Shift+Enter 同语义）
  if (event.metaKey || event.ctrlKey) {
    event.preventDefault();
    editorRef.value?.insertAtCaret("\n");
    return;
  }
  if (!event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
  // Shift+Enter 不拦截：交给编辑器 beforeinput 的 insertParagraph 换行
}

/** 悬浮正文引用 token 时高亮上方对应附件 chip */
function onTokenHover(id: string | null) {
  hoveredAttachmentId.value = id;
}

function removeAttachment(id: string) {
  const att = attachments.value.find((item) => item.id === id);
  chatStore.removeAttachment(id);
  if (att && input.value.includes(`$${att.name}`)) {
    input.value = input.value.split(`$${att.name}`).join("");
  }
}
</script>

<template>
  <!-- 与消息区同一背板；输入面是一块深色圆角壳，内部上文本、下工具条。
       左侧与消息区共用 --chat-gutter 引导线槽，保持两列对齐（见 styles.css） -->
  <div :data-compact="isCompactBar || undefined" class="composer-dock flex-none bg-[var(--color-main-bg)] pl-[var(--chat-gutter)] pr-4 pb-4 pt-2">
    <div class="relative mx-auto max-w-[var(--chat-content-w)]">
      <!-- Agent 提问卡：贴在输入框上方，回答动作紧邻输入位置 -->
      <AskUserCard v-if="chatStore.pendingAsk" :key="chatStore.sessionId" class="mb-2" />

      <!-- 技能面板：技能目录带 panel.json 就渲染（自带 HTML 走沙箱 iframe，否则内置指标行） -->
      <SkillPanelHost />

      <!-- 本会话调用感知：Agent 用了哪些技能 / MCP 服务，弹出动效 tag。
           固定在输入壳正上方：tag 与输入框永远相邻，附件一律排在它之上（无 tag 时自身不渲染） -->
      <SkillUsageTags />

      <!-- 输入壳：细边框 + 圆角，聚焦或拖入文件时描边强调色 -->
      <div
        data-composer-shell=""
        class="composer-surface border bg-[var(--color-composer-surface)] shadow-[var(--shadow-composer)] transition-colors focus-within:border-[var(--color-line-strong)]"
        :class="
          dragging
            ? 'border-[color-mix(in_srgb,var(--color-accent)_50%,var(--color-line))]'
            : 'border-[var(--color-line)]'
        "
        @dragenter="onDragEnter"
        @dragover="onDragOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
        @paste="onPaste"
      >
        <ComposerAttachments :attachments="attachments" :element-marks="elementMarks" :image-urls="imageUrls" :hovered-attachment-id="hoveredAttachmentId" @remove="removeAttachment" />
        <p v-if="dragging" class="composer-drop-hint" role="status">{{ t("composerSurface.drop") }}</p>
        <label class="sr-only" for="chat-input">{{ t("chat.messageInput") }}</label>
        <!-- 编辑插入（分叉）提示：发送后从被编辑消息处替换其后旧分支 -->
        <div
          v-if="editAnchorId"
          class="mb-1.5 flex items-center gap-2 rounded-lg bg-[var(--color-menu-active)] px-2 py-1 text-[11px] text-[var(--color-txt)]"
        >
          <span class="min-w-0 flex-1 truncate">{{ t("chat.insertEditHint") }}</span>
          <Button
            variant="ghost"
            size="icon-xs"
            class="flex-none rounded-md text-[var(--color-dim)] hover:text-[var(--color-txt-strong)]"
            :aria-label="t('chat.cancelInsertEdit')"
            :title="t('common.cancel')"
            @click="chatStore.cancelEdit()"
          >
            <X class="size-3" />
          </Button>
        </div>
        <QueuedMessages
          :items="queuedMessages"
          :insert-disabled="chatStore.insertActive"
          :running="isRunning"
          @promote="chatStore.promoteQueued"
          @edit="chatStore.editQueued"
          @remove="chatStore.removeQueued"
          @insert="chatStore.insertQueued"
        />
        <ComposerEditor
          id="chat-input"
          :aria-controls="triggers.open.value ? suggestionId : undefined"
          :aria-autocomplete="triggers.open.value ? 'list' : undefined"
          :aria-activedescendant="triggers.open.value && triggers.activeItem.value ? suggestionId + '-' + triggers.active.value : undefined"
          ref="editorRef"
          :model-value="input"
          :attachments="attachments"
          :elements="elementMarks"
          :mention-exclude="triggers.activeTokenRange.value"
          :placeholder="composerPlaceholder"
          @update:model-value="onModelValue"
          @token-hover="onTokenHover"
          @keydown="onKeydown"
          @click="triggers.evaluate"
          @compositionstart="composing = true"
          @compositionend="composing = false"
        />

        <div v-if="needsComputerUse" class="mt-1 flex flex-wrap items-center gap-x-2 text-[12px] text-[var(--color-mut)]">
          <span>{{ t("chat.trigger.disabled") }}</span>
          <Button variant="ghost" size="sm" class="h-6 px-1 text-[var(--color-link)]"
            @click="triggers.close(); permissions.openSettings('permissions')">
            {{ t("chat.trigger.permissions") }}
          </Button>
        </div>
        <div
          v-if="voiceMessage"
          role="alert"
          class="mt-2 flex items-center gap-2 text-[13px] text-[var(--color-mut)]"
        >
          <TriangleAlert :size="16" class="flex-none text-[var(--agent-approval)]" aria-hidden="true" />
          <span class="min-w-0 flex-1">{{ voiceMessage }}</span>
          <Button v-if="voicePermission" variant="outline" size="sm" @click="openVoiceSettings">
            {{ t("system-abilities.voice.openSettings") }}
          </Button>
          <Button variant="ghost" size="icon-sm" :aria-label="t('common.close')" @click="cancelVoice">
            <X :size="16" />
          </Button>
        </div>
        <div
          v-if="voiceActive"
          :data-voice-phase="voicePhase"
          class="mt-2 flex min-w-0 items-center gap-2 border-t border-[var(--color-line)] pt-2 text-[13px] text-[var(--color-txt)]"
        >
          <template v-if="voicePhase === 'recording'">
            <Mic :size="16" aria-hidden="true" class="flex-none text-[var(--color-accent)]" />
            <span class="tabular-nums text-[var(--color-mut)]">{{ voiceDuration }}</span>
            <span v-if="voiceLevels.length" aria-hidden="true" class="flex h-6 w-16 flex-none items-center justify-end gap-px">
              <span
                v-for="(level, index) in voiceLevels"
                :key="index"
                class="w-0.5 rounded-full bg-[var(--color-accent)] motion-safe:transition-[height]"
                :style="{ height: Math.max(2, Math.round(level * 24)) + 'px' }"
              />
            </span>
          </template>
          <LoaderCircle v-else :size="16" class="flex-none motion-safe:animate-spin" aria-hidden="true" />
          <span role="status" class="min-w-0 flex-1 break-words">
            <template v-if="voicePhase === 'starting'">{{ t("system-abilities.voice.starting") }}</template>
            <template v-else-if="voicePhase === 'transcribing'">{{ t("system-abilities.voice.transcribing") }}</template>
            <template v-else>{{ voicePartial.slice(-96) || t("system-abilities.voice.listening") }}</template>
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            :title="t('system-abilities.voice.cancel') + ' (Esc)'"
            :aria-label="t('system-abilities.voice.cancel')"
            @click="cancelVoice"
          >
            <X :size="18" />
          </Button>
          <Button
            v-if="voicePhase === 'recording'"
            size="icon-sm"
            class="rounded-full"
            :aria-label="t('system-abilities.voice.stop')"
            :title="t('system-abilities.voice.stopTitle')"
            @mousedown.prevent
            @click="finishVoice"
          >
            <Check :size="18" />
          </Button>
        </div>

        <!-- 底栏保留附件、实际权限与模型/发送；权限也支持 /mode 命令。 -->
        <div ref="bottomBarEl" class="mt-3 flex flex-col gap-1.5">
          <!-- 附件在左，模型与发送在右，共用一行。 -->
          <div data-composer-bar="" class="flex min-w-0 flex-nowrap items-center justify-between gap-x-2">
            <div class="flex min-w-0 flex-nowrap items-center gap-1">
              <FileInput :ref="(el) => fileInputEl = el && '$el' in el ? el.$el : null" multiple class="hidden" @change="onPickFiles" />
              <ComposerActionsMenu @prepare="rememberMenuCaret" @choose="onComposerAction" />
              <PermissionPicker ref="permissionPickerRef" :compact="isCompactBar" @closed="editorRef?.focus()" />
              <TeamCollaborationToggle :compact="isCompactBar" />
            </div>

            <div class="composer-controls flex min-w-0 items-center gap-1">
              <Button
                v-if="fastModeAvailable"
                type="button"
                :variant="fastMode ? 'secondary' : 'ghost'"
                size="xs"
                :disabled="isPreparing"
                :aria-pressed="fastMode"
                :aria-description="t('chat.fastModeHint')"
                :title="t('chat.fastModeHint')"
                @click="fastMode = !fastMode"
              >
                {{ t("chat.fastMode") }}
              </Button>
              <EffortSlider
                v-if="selectedSupportsReasoning"
                v-model="effort"
                :allowed="allowedEfforts"
                :compact="isCompactBar"
              />
              <ModelPicker ref="modelPickerRef" :compact="isCompactBar" />
              <Button
                v-if="voiceSupported && !voiceActive"
                variant="ghost"
                size="icon-sm"
                class="flex-none text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]"
                :aria-label="t('system-abilities.voice.start')"
                :title="t('system-abilities.voice.startTitle')"
                @mousedown.prevent
                @click="startVoice"
              >
                <Mic class="size-[18px]" />
              </Button>
              <!-- 计划模式批准：把「批准执行」填进正文（可编辑、不发送），由用户自己回车/点发送 -->
              <Button
                v-if="showPlanApproval"
                variant="ghost"
                class="items-center gap-1 rounded-lg text-[11px] text-[var(--color-accent)] transition-colors hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)]"
                :class="isCompactBar ? 'size-7 justify-center' : 'h-7 px-2'"
                :aria-label="t('session-mode.sessionMode.plan.approve')"
                :title="t('session-mode.sessionMode.plan.approveTitle')"
                @click="fillPlanApproval"
              >
                <Check class="size-[18px]" aria-hidden="true" />
                <span v-if="!isCompactBar" class="whitespace-nowrap">{{ t("session-mode.sessionMode.plan.approve") }}</span>
              </Button>
              <!-- 发送按钮位即运行状态位：运行中变停止，暂停时变继续 -->
              <Button
                v-if="isRunning || isPaused"
                variant="ghost"
                class="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-send-empty)] text-[var(--color-send-fg)] transition-colors hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)]"
                :aria-label="isPaused ? t('chat.resume') : t('chat.stop')"
                :title="isPaused ? t('chat.resume') : t('chat.stop')"
                @click="isPaused ? chatStore.resume() : chatStore.cancel()"
              >
                <Play v-if="isPaused" class="size-[18px]" />
                <Square v-else class="size-[18px]" />
              </Button>
              <Button
                v-if="!(isRunning || isPaused) || hasDraft"
                variant="ghost"
                class="flex size-8 shrink-0 items-center justify-center rounded-full disabled:opacity-45"
                :class="
                  canSubmit
                    ? 'bg-[var(--color-accent)] text-[var(--color-accent-fg)] hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)] dark:hover:bg-[var(--color-accent)] hover:opacity-90'
                    : 'bg-[var(--color-send-empty)] text-[var(--color-send-fg)]'
                "
                :disabled="!canSubmit"
                :aria-label="isPreparing ? t('chat.bubble.thinking') : canQueue ? t('composerSurface.queue') : t('chat.send')"
                :title="canQueue ? t('composerSurface.queue') : undefined"
                @click="sendMessage()"
              >
                <LoaderCircle v-if="isPreparing" class="size-[18px] animate-spin" />
                <Queue v-else-if="canQueue" class="size-[18px]" />
                <ArrowUp v-else class="size-[18px]" />
              </Button>
            </div>
          </div>

        </div>
      </div>

      <ChatStarters
        v-if="!chatStore.messages.length && !isRunning && !chatStore.pendingAsk && !chatStore.pendingApproval"
        :class="{ invisible: hasDraft }"
        :inert="hasDraft"
        @choose="startDraft"
      />
      <div
        class="mt-1.5 flex min-h-4 items-center justify-center text-center text-[11px] text-[var(--color-dim)]"
      >
        {{ t("chat.aiDisclaimer") }}
      </div>

      <div
        v-if="triggers.open.value"
        ref="triggerListEl"
        :id="triggers.kind.value !== 'file' ? suggestionId : undefined"
        class="absolute inset-x-0 bottom-[calc(100%+6px)] z-20 flex max-h-[300px] flex-col overflow-hidden rounded-xl border border-[var(--color-line-strong)] bg-[var(--color-popover)] shadow-[var(--shadow-menu)]"
        :role="triggers.kind.value === 'file' ? 'group' : 'listbox'"
        data-browser-overlay-geometry
        :aria-label="t('chat.triggerSuggestions')"
      >
        <!-- 分类可换行，避免窄窗口遮挡当前条目 -->
        <div
          v-if="triggers.kind.value === 'file'"
          class="flex flex-none flex-wrap items-center gap-0.5 border-b border-[var(--color-line-soft)] px-2 py-1.5"
          role="tablist"
          :aria-label="t('chat.triggerSuggestions')"
        >
          <Button variant="bare"
            v-for="category in triggers.categories.value"
            :key="category.id"
            type="button"
            role="tab"
            class="flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] transition-colors"
            :class="
              triggers.category.value === category.id
                ? 'bg-[var(--color-menu-active)] font-semibold text-[var(--color-txt-strong)]'
                : 'text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)]'
            "
            :aria-selected="triggers.category.value === category.id"
            @mousedown.prevent
            @click="triggers.setCategory(category.id)"
          >
            {{ t(`chat.trigger.category.${category.id}`) }}
            <Tag v-if="category.count !== null" size="compact" variant="outline" class="bg-[var(--color-chip-bg)] tabular-nums text-[var(--color-dim)]">
              {{ category.count }}
            </Tag>
          </Button>
        </div>

        <div class="min-h-0 flex-1 overflow-auto p-1.5" :id="triggers.kind.value === 'file' ? suggestionId : undefined" :role="triggers.kind.value === 'file' ? 'listbox' : undefined" :aria-label="t('chat.triggerSuggestions')">
          <Button
            v-for="(item, index) in triggers.items.value"
            :key="item.insert + index"
            variant="ghost"
            class="flex w-full items-center justify-start gap-2 rounded-lg px-2 py-1.5 text-left font-normal"
            :class="
              index === triggers.active.value
                ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
                : 'text-[var(--color-txt)]'
            "
            role="option"
            :id="suggestionId + '-' + index"
            :title="item.desc && item.desc !== item.label ? item.label + ' · ' + item.desc : item.label"
            :aria-selected="index === triggers.active.value"
            @mousedown.prevent
            @mousemove="triggers.active.value = index"
            @click="triggers.apply(item)"
          >
            <!-- 左侧图标：文件/目录用文件图标，专家与项目用语义图标 -->
            <ReferenceIcon v-if="item.reference" :reference="item.reference" class="size-[18px] shrink-0" />
            <FileIcon
              v-else-if="item.icon === 'file' || item.icon === 'dir'"
              :path="item.label"
              :kind="item.icon === 'dir' ? 'directory' : 'file'"
              class="size-[18px] w-[18px] shrink-0"
            />
            <UsersGroup
              v-else-if="item.icon === 'agent'"
              class="size-[18px] shrink-0 text-[var(--color-accent)]"
              aria-hidden="true"
            />
            <Folder
              v-else-if="item.icon === 'project' || item.icon === 'pick'"
              class="size-[18px] shrink-0 text-[var(--color-mut)]"
              aria-hidden="true"
            />
            <Wrench
              v-else-if="item.icon === 'mcp'"
              class="size-[18px] shrink-0 text-[var(--color-mut)]"
              aria-hidden="true"
            />
            <Terminal
              v-else-if="item.icon === 'command'"
              class="size-[18px] shrink-0 text-[var(--color-mut)]"
              aria-hidden="true"
            />
            <Sparkles v-else class="size-[18px] shrink-0 text-[var(--color-mut)]" aria-hidden="true" />
            <span class="min-w-0 max-w-[62%] truncate text-[13px]" :title="item.label">{{ item.label }}</span>
            <span v-if="item.desc !== item.label" class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-dim)]">
              {{ item.desc }}
            </span>
            <Tag size="compact" variant="outline"
              v-if="item.uploaded"
              class="shrink-0 text-[var(--color-dim)]"
            >
              {{ t("chat.uploaded") }}
            </Tag>
          </Button>
          <div v-if="triggers.status.value" role="status" class="px-2.5 py-2 text-[12px] text-[var(--color-mut)]">
            {{ triggers.status.value }}
          </div>
          <div v-else-if="!triggers.items.value.length" class="px-2.5 py-2 text-[12px] text-[var(--color-mut)]">
            {{ triggers.kind.value === "mcp" ? t("chat.noMcpRunning") : t("chat.noMatch") }}
          </div>
        </div>

        <!-- 快捷键提示：Tab 只在选中真实目录时出现（那时 Tab 确实是进入目录） -->
        <div
          class="flex flex-none flex-wrap items-center gap-x-2.5 gap-y-0.5 border-t border-[var(--color-line-soft)] px-2.5 py-1 text-[10px] text-[var(--color-dim)]"
        >
          <span>{{ t("chat.trigger.hint.select") }}</span>
          <span v-if="triggers.kind.value === 'file'">{{ t("chat.trigger.hint.switchCategory") }}</span>
          <span>{{ t("chat.trigger.hint.enter") }}</span>
          <span v-if="triggers.activeIsDir.value">{{ t("chat.trigger.hint.tabDir") }}</span>
          <span>{{ t("chat.trigger.hint.esc") }}</span>
        </div>
      </div>

      <ContextUsagePicker ref="contextPickerRef" @closed="editorRef?.focus()" />

      <!-- /help：本地斜杠命令清单（只列真实可执行的命令） -->
      <Dialog v-model:open="slashHelpOpen">
        <DialogContent class="gap-2 sm:max-w-[420px]">
          <DialogTitle>{{ t("chat.slash.help") }}</DialogTitle>
          <DialogDescription>{{ t("chat.slash.helpDesc") }}</DialogDescription>
          <ul class="mt-1 flex flex-col gap-1">
            <li v-for="command in SLASH_COMMANDS" :key="command.id" class="flex items-baseline gap-2">
              <code class="shrink-0 font-[family-name:var(--font-mono)] text-[12px] text-[var(--color-txt-strong)]">
                /{{ command.name }}
              </code>
              <span class="min-w-0 flex-1 text-[12px] text-[var(--color-mut)]">
                {{ t(`chat.${command.descKey}`) }}
              </span>
            </li>
          </ul>
        </DialogContent>
      </Dialog>
    </div>
  </div>
</template>

<style scoped>
/* 通常让快捷输入菜单向上浮出。终端挤压对话区时才在输入区内滚动。 */
@container conversation (max-height: 300px) {
  .composer-dock:has(.ask-card) { max-height: 100cqh; overflow-y: auto; }
}
.composer-surface { position:relative; border-radius:var(--chat-composer-radius); padding:11px 15px 6px 14px; }
.composer-controls { flex-shrink:1; }
.composer-controls :deep([data-slot="button"]) { flex-shrink:0; }
.composer-drop-hint { margin:0 0 8px; color:var(--color-mut); font-size:12px; }
.composer-dock[data-compact] .composer-surface {
  border-radius:max(0px, calc(var(--chat-composer-radius) - 2px));
  padding-inline:12px;
}
</style>
