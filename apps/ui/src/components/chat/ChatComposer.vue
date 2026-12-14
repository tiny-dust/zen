<script setup lang="ts">
import { IconArrowUp as ArrowUp, IconAt, IconBolt, IconCheck as Check, IconFolder as Folder, IconPlaylistAdd, IconLoader2 as LoaderCircle, IconMicrophone as Mic, IconPlayerPlay as Play, IconSparkles as Sparkles, IconSquare as Square, IconTerminal2 as Terminal, IconAlertTriangle as TriangleAlert, IconTool as Wrench, IconX as X, IconUsersGroup as UsersGroup } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import ComposerAttachments from "@/components/chat/ComposerAttachments.vue";
import ComposerActionsMenu, { type ComposerAction } from "@/components/chat/ComposerActionsMenu.vue";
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
import { DropdownMenuCheckboxItem } from "@/components/ui/dropdown-menu";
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
import { cancelVoiceInput, useVoiceInput } from "@/composables/useSystemAbilities";
import { SLASH_COMMANDS, type SlashCommandId } from "@/lib/slash-commands";
import { useChatStore } from "@/stores/chat";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";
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
const canSubmit = computed(() => canSend.value || canQueue.value);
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

// 按拖动后的实际可用宽度收纳。先保留模型名，最窄时再将团队和 Fast 放进添加菜单。
const isCompactBar = computed(() => bottomBarWidth.value ? bottomBarWidth.value < 640 : viewportCompact.value);
const isNarrowBar = computed(() => bottomBarWidth.value > 0 && bottomBarWidth.value < 400);
const iconOnlyModel = computed(() => bottomBarWidth.value ? bottomBarWidth.value < 336 : viewportCompact.value);
const showStarters = computed(() =>
  !chatStore.messages.length && !chatStore.pendingAsk && !chatStore.pendingApproval &&
  !chatStore.lastError && !isPreparing.value && !isRunning.value,
);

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

// 语音输入（平台不支持时按钮隐藏；点击开始 → 再点结束 → 转写插入光标处）
const {
  supported: voiceSupported,
  recording: voiceRecording,
  transcribing: voiceTranscribing,
  partialText: voicePartial,
  toggle: toggleVoice,
} = useVoiceInput();

/** macOS 麦克风/语音识别授权被拒的特征文案（Swift 工具 stderr 透传） */
const MIC_PERMISSION_DENIED = /microphone permission|speech recognizer|permission denied|麦克风|权限/i;
/** 权限引导横幅：关闭后本次会话内不再弹（重新触发错误会再展示） */
const voicePermHint = ref(false);

/** macOS 麦克风授权面板深链（TCC Privacy_Microphone；语音识别在同面板相邻项） */
function openMicSettings() {
  void window.vela?.app.openExternal(
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  );
}

// 会话切换/组件销毁：丢掉未转写的录音，避免转写文本落到别的会话输入框
watch(() => chatStore.sessionId, () => void cancelVoiceInput());
onBeforeUnmount(() => void cancelVoiceInput());

async function onMicClick() {
  try {
    const text = await toggleVoice();
    if (text) {
      editorRef.value?.insertAtCaret(text);
      editorRef.value?.focus();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    // macOS 权限被拒（麦克风 / 语音识别）：展示授权引导横幅而不是只报错
    if (MIC_PERMISSION_DENIED.test(message)) {
      voicePermHint.value = true;
      return;
    }
    chatStore.statusText =
      message && message !== "EMPTY" ? message : t("system-abilities.voice.emptyResult");
  }
}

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

const triggers = useComposerTriggers({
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
const quickActions = [
  { action: "reference", label: "composerSurface.reference", icon: IconAt },
  { action: "skill", label: "composerSurface.skills", icon: Sparkles },
  { action: "mcp", label: "composerSurface.tools", icon: Wrench },
] as const;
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

/** 发送：`//xxx` 表示字面量文本，去掉一个斜杠再发，避免被当成命令 */
function sendMessage() {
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
  if (triggers.onKeydown(event)) {
    return;
  }
  if (event.isComposing || composing.value) {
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
  <div :data-compact="isCompactBar || undefined" class="composer-dock flex-none bg-[var(--color-main-bg)] px-[var(--chat-gutter)] pb-3 pt-2">
    <div class="relative mx-auto max-w-[var(--chat-content-w)]">
      <!-- Agent 提问卡：贴在输入框上方，回答动作紧邻输入位置 -->
      <AskUserCard v-if="chatStore.pendingAsk" :key="chatStore.sessionId" class="mb-2" />

      <!-- 技能面板：技能目录带 panel.json 就渲染（自带 HTML 走沙箱 iframe，否则内置指标行） -->
      <SkillPanelHost />

      <!-- 语音授权引导（macOS 拒绝麦克风/识别授权时）：报错旁直接给系统设置入口 -->
      <div
        v-if="voicePermHint"
        class="mb-2 flex items-center gap-2 rounded-xl border border-[color-mix(in_srgb,var(--agent-approval)_35%,var(--color-line))] bg-[color-mix(in_srgb,var(--agent-approval)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--color-mut)]"
      >
        <TriangleAlert :size="14" class="flex-none text-[var(--agent-approval)]" />
        <span class="min-w-0 flex-1">{{ t("system-abilities.voice.micDenied") }}</span>
        <Button variant="outline" size="sm" class="flex-none" @click="openMicSettings">
          {{ t("system-abilities.voice.openSettings") }}
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          class="flex-none rounded-md hover:text-[var(--color-txt-strong)]"
          :aria-label="t('common.close')"
          @click="voicePermHint = false"
        >
          <X :size="13" />
        </Button>
      </div>

      <!-- 语音实时字幕：录音期间识别器 partial 结果实时上屏，说完即所见 -->
      <div
        v-if="voiceRecording"
        class="mb-2 flex min-h-[34px] items-center gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--color-accent)_30%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-accent)_6%,transparent)] px-3 py-2 text-[13px] text-[var(--color-txt)]"
        role="status"
        :aria-label="t('system-abilities.voice.listening')"
      >
        <span class="relative flex size-2.5 flex-none">
          <span class="absolute inline-flex size-full animate-ping rounded-full bg-[var(--color-accent)] opacity-60" />
          <span class="relative inline-flex size-2.5 rounded-full bg-[var(--color-accent)]" />
        </span>
        <span class="min-w-0 flex-1 break-words text-[var(--color-txt)]">
          {{ voicePartial || t("system-abilities.voice.listening") }}
        </span>
        <span
          v-if="voiceTranscribing"
          class="flex-none text-[11px] text-[var(--color-mut)]"
        >
          {{ t("system-abilities.voice.transcribing") }}
        </span>
      </div>

      <!-- 本会话调用感知：Agent 用了哪些技能 / MCP 服务，弹出动效 tag。
           固定在输入壳正上方：tag 与输入框永远相邻，附件一律排在它之上（无 tag 时自身不渲染） -->
      <SkillUsageTags />

      <!-- 输入壳：细边框 + 圆角，聚焦或拖入文件时描边强调色 -->
      <div
        data-composer-shell=""
        class="composer-surface"
        :data-dragging="dragging || undefined"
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

        <div ref="bottomBarEl" class="composer-toolbar">
          <div data-composer-bar="" class="flex min-w-0 flex-nowrap items-center justify-between gap-x-2">
            <div class="composer-tools flex shrink-0 items-center gap-1">
              <input ref="fileInputEl" type="file" multiple class="hidden" @change="onPickFiles" />
              <ComposerActionsMenu @prepare="rememberMenuCaret" @choose="onComposerAction">
                <template v-if="isNarrowBar" #options>
                  <DropdownMenuCheckboxItem
                    :model-value="chatStore.collaborationEnabled"
                    :disabled="!!chatStore.sessionRuntimeCli"
                    :title="t(chatStore.sessionRuntimeCli ? 'teamCollaboration.cliUnavailable' : isRunning ? 'teamCollaboration.nextRun' : 'teamCollaboration.hint')"
                    @update:model-value="chatStore.setCollaborationEnabled($event === true)"
                  >
                    <UsersGroup aria-hidden="true" />{{ t('teamCollaboration.title') }}
                  </DropdownMenuCheckboxItem>
                  <DropdownMenuCheckboxItem v-if="fastModeAvailable" v-model="fastMode" :disabled="isPreparing" :title="t('chat.fastModeHint')">
                    <IconBolt aria-hidden="true" />{{ t('chat.fastMode') }}
                  </DropdownMenuCheckboxItem>
                </template>
              </ComposerActionsMenu>
              <PermissionPicker ref="permissionPickerRef" :compact="isCompactBar" @closed="editorRef?.focus()" />
              <TeamCollaborationToggle v-if="!isNarrowBar" :compact="isCompactBar" />
            </div>

            <div class="composer-controls flex min-w-0 items-center gap-1">
              <Button
                v-if="fastModeAvailable && !isNarrowBar"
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
              <ModelPicker ref="modelPickerRef" :compact="iconOnlyModel" />
              <!-- 语音输入：平台不支持时隐藏；录音中变停止（点击结束并转写） -->
              <Button
                v-if="voiceSupported"
                variant="ghost"
                size="icon-sm"
                class="flex-none transition-colors"
                :class="
                  voiceRecording
                    ? 'text-[var(--color-accent)] hover:text-[var(--color-accent)]'
                    : 'text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]'
                "
                :disabled="voiceTranscribing"
                :aria-label="voiceRecording ? t('system-abilities.voice.stop') : t('system-abilities.voice.start')"
                :title="voiceRecording ? t('system-abilities.voice.stopTitle') : t('system-abilities.voice.startTitle')"
                @click="onMicClick"
              >
                <Square v-if="voiceRecording" class="size-[18px]" />
                <Mic v-else class="size-[18px]" />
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
                class="composer-run"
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
                class="composer-submit"
                :disabled="!canSubmit"
                :aria-label="isPreparing ? t('chat.bubble.thinking') : canQueue ? t('composerSurface.queue') : t('chat.send')"
                :title="isPreparing ? t('chat.bubble.thinking') : canQueue ? t('composerSurface.queue') : t('chat.send')"
                @click="sendMessage()"
              >
                <LoaderCircle v-if="isPreparing" class="size-[18px] animate-spin" />
                <IconPlaylistAdd v-else-if="canQueue" class="size-[18px]" />
                <ArrowUp v-else class="size-[18px]" />
              </Button>
            </div>
          </div>

        </div>
      </div>

      <div v-if="showStarters" class="composer-starters">
        <Button
          v-for="item in quickActions" :key="item.action" variant="outline" size="sm"
          :data-quick-action="item.action"
          @pointerdown.capture="rememberMenuCaret" @keydown.capture="rememberMenuCaret"
          @click="onComposerAction(item.action)"
        >
          <component :is="item.icon" aria-hidden="true" />
          {{ t(item.label) }}
        </Button>
      </div>
      <div class="composer-caption" :class="{ 'is-welcome': showStarters }">
        <span>{{ t("chat.aiDisclaimer") }}</span>
        <span v-if="!showStarters && !triggers.open.value" class="composer-keys">
          {{ t(showReplySuggestion ? 'chat.acceptSuggestion' : 'chat.lineBreak') }}
        </span>
      </div>

      <div
        v-if="triggers.open.value"
        ref="triggerListEl"
        class="composer-trigger-list absolute inset-x-0 bottom-[calc(100%+6px)] z-20 flex max-h-[300px] flex-col overflow-hidden rounded-xl border border-[var(--color-line-strong)] bg-[var(--color-popover)] shadow-[var(--shadow-menu)]"
        role="listbox"
        data-browser-overlay-geometry
        :aria-label="t('chat.triggerSuggestions')"
      >
        <!-- @ 菜单：智能体 / 文件 / 项目 三个分类（计数取当前过滤结果） -->
        <div
          v-if="triggers.kind.value === 'file'"
          class="flex flex-none items-center gap-1 border-b border-[var(--color-line-soft)] px-2 py-1.5"
          role="tablist"
          :aria-label="t('chat.triggerSuggestions')"
        >
          <button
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
            <Tag size="compact" variant="outline" class="bg-[var(--color-chip-bg)] tabular-nums text-[var(--color-dim)]">
              {{ category.count }}
            </Tag>
          </button>
        </div>

        <div class="min-h-0 flex-1 overflow-auto p-1.5">
          <Button
            v-for="(item, index) in triggers.items.value"
            :key="item.label + item.desc"
            variant="ghost"
            class="flex w-full items-center justify-start gap-2 rounded-lg px-2 py-1.5 text-left font-normal"
            :class="
              index === triggers.active.value
                ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
                : 'text-[var(--color-txt)]'
            "
            role="option"
            :aria-selected="index === triggers.active.value"
            @mousedown.prevent
            @mouseenter="triggers.active.value = index"
            @click="triggers.apply(item)"
          >
            <!-- 左侧图标：文件/目录用文件图标，专家与项目用语义图标 -->
            <FileIcon
              v-if="item.icon === 'file' || item.icon === 'dir'"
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
              v-else-if="item.icon === 'project'"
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
            <span class="min-w-0 flex-none max-w-[45%] truncate text-[13px]">{{ item.label }}</span>
            <span class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-dim)]">
              {{ item.desc }}
            </span>
            <Tag size="compact" variant="outline"
              v-if="item.uploaded"
              class="shrink-0 text-[var(--color-dim)]"
            >
              {{ t("chat.uploaded") }}
            </Tag>
          </Button>
          <div v-if="!triggers.items.value.length" class="px-2.5 py-2 text-[12px] text-[var(--color-mut)]">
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
.composer-surface {
  position: relative;
  padding: 14px 12px 10px;
  border: 1px solid var(--color-line-strong);
  border-radius: var(--chat-composer-radius);
  background: var(--color-composer-surface);
  box-shadow: var(--shadow-composer);
  transition: border-color var(--motion-fast), box-shadow var(--motion-fast);
}
.composer-surface:focus-within, .composer-surface[data-dragging] {
  border-color: color-mix(in srgb, var(--color-accent) 65%, var(--color-line));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 10%, transparent), var(--shadow-composer);
}
.composer-surface[data-dragging] { border-style: dashed; }
.composer-drop-hint { margin: 0 0 8px; color: var(--color-accent); font-size: var(--font-size-xs); }
.composer-toolbar { margin-top: 12px; }
.composer-controls { flex: 1; justify-content: flex-end; }
.composer-submit, .composer-run {
  width: var(--control-h-ms);
  height: var(--control-h-ms);
  flex: none;
  padding: 0;
  margin-inline-start: 4px;
  border-radius: var(--radius-md);
  background: var(--color-send);
  color: var(--color-send-fg);
}
.composer-submit:enabled:hover, .composer-run:hover {
  color: var(--color-send-fg);
  background: color-mix(in srgb, var(--color-send) 92%, var(--color-txt-strong));
}
.composer-submit:disabled, .composer-run {
  background: var(--color-sunken);
  color: var(--color-mut);
  opacity: 1;
}
.composer-submit:disabled { color: var(--color-dim); }
.composer-run { border-color: var(--color-line-strong); }
.composer-starters {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 16px;
}
.composer-starters button {
  color: var(--color-mut);
  font-size: var(--font-size-xs);
  font-weight: 500;
  gap: 6px;
}
.composer-starters button:hover, .composer-starters button:focus-visible { color: var(--color-txt-strong); }
.composer-caption {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 8px 4px 0;
  font-size: var(--font-size-xs);
  line-height: 1.4;
  color: var(--color-mut);
}
.composer-caption.is-welcome { justify-content: center; margin-top: 16px; }
.composer-trigger-list { max-height: min(300px, 55cqh); }
.composer-starters ~ .composer-trigger-list { max-height: clamp(120px, 50cqh - 92px, 300px); }
@container conversation (max-width: 480px) {
  .composer-surface { padding-inline: 8px; }
  .composer-controls, .composer-tools { gap: 2px; }
  .composer-caption { justify-content: center; }
  .composer-keys { display: none; }
  .composer-starters { gap: 4px; }
  .composer-starters button { padding-inline: 6px; }
}
@container conversation (max-height: 440px) {
  .composer-starters, .composer-caption { display: none; }
  .composer-surface { padding-block: 8px; }
  .composer-toolbar { margin-top: 4px; }
}
@container conversation (max-height: 300px) {
  .composer-dock:has(.ask-card) { max-height: 100cqh; overflow-y: auto; }
}
@media (prefers-reduced-motion: reduce) {
  .composer-surface { transition: none; }
}
</style>
