<script setup lang="ts">
import { IconArrowUp as ArrowUp, IconCheck as Check, IconChevronDown as ChevronDown, IconFolder as Folder, IconPhotoPlus as ImagePlus, IconWorld as Globe, IconLoader2 as LoaderCircle, IconMicrophone as Mic, IconPlayerPlay as Play, IconPlus as Plus, IconRobot as Bot, IconSparkles as Sparkles, IconSquare as Square, IconTerminal2 as Terminal, IconAlertTriangle as TriangleAlert, IconTool as Wrench, IconUserCircle as UserCircle, IconSitemap as Workflow, IconX as X, IconUsersGroup as UsersGroup } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import FileIcon from "@/components/files/FileIcon.vue";
import ComposerEditor from "@/components/chat/ComposerEditor.vue";
import ImageStudioDialog from "@/components/chat/ImageStudioDialog.vue";
import AskUserCard from "@/components/chat/AskUserCard.vue";
import EffortSlider from "@/components/chat/EffortSlider.vue";
import ModelPicker from "@/components/chat/ModelPicker.vue";
import PermissionPicker from "@/components/chat/PermissionPicker.vue";
import SessionModePicker from "@/components/chat/SessionModePicker.vue";
import PromptPicker from "@/components/chat/PromptPicker.vue";
import WorkspacePicker from "@/components/chat/WorkspacePicker.vue";
import ComposerBranchPicker from "@/components/chat/ComposerBranchPicker.vue";
import ContextUsagePicker from "@/components/chat/ContextUsagePicker.vue";
import GoalChip from "@/components/chat/GoalChip.vue";
import QueuedMessages from "@/components/chat/QueuedMessages.vue";
import SkillPanelHost from "@/components/chat/SkillPanelHost.vue";
import SkillUsageTags from "@/components/chat/SkillUsageTags.vue";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useComposerFiles } from "@/composables/useComposerFiles";
import { useComposerTriggers } from "@/composables/useComposerTriggers";
import { useMediaQuery } from "@/composables/useMediaQuery";
import { useOverlayGeometry } from "@/composables/useOverlayGeometry";
import { cancelVoiceInput, useVoiceInput } from "@/composables/useSystemAbilities";
import { formatElementDetail } from "@/lib/browser-element";
import { SLASH_COMMANDS, type SlashCommandId } from "@/lib/slash-commands";
import { useChatStore } from "@/stores/chat";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";
import { useSettingsStore } from "@/stores/settings";
import { useWorkspaceStore } from "@/stores/workspace";

import type { ComposerElementMark } from "@/lib/browser-element";
import type { ChatGptAuthStatus, CliRuntimeId, GeneratedImageRecord, ReasoningEffort } from "@zen/shared";

const { t } = useI18n();
const emit = defineEmits<{ openWorkflow: [] }>();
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
const advancedOpen = ref(false);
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

/** 小屏/窄底栏：权限、模型、提示词只显示 icon */
const isCompactBar = computed(() => {
  if (viewportCompact.value) {
    return true;
  }
  return bottomBarWidth.value > 0 && bottomBarWidth.value < 720;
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
  void window.zen?.app.openExternal(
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
  insertAtCaret: (text) => {
    editorRef.value?.insertAtCaret(text);
  },
  insertAtPoint: (x, y, refs) => editorRef.value?.insertAtPoint(x, y, refs) ?? false,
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
  return showReplySuggestion.value ? replySuggestionText.value : t("chat.placeholderIdle");
});

/** 斜杠命令帮助弹窗：列出全部本地命令 */
const slashHelpOpen = ref(false);

/** 生图弹层：生成结果落本地素材库，插入即登记为当前会话附件 */
const imageStudioOpen = ref(false);

function onImageInsert(record: GeneratedImageRecord) {
  chatStore.registerAttachmentRef({
    name: record.fileName,
    path: record.path,
    size: record.sizeBytes,
    isImage: true,
  });
}

/** 底栏三个面板：命令需要程序化打开它们自己的弹层 */
interface PickerHandle {
  openPanel: () => void;
}
const modelPickerRef = ref<PickerHandle | null>(null);
const contextPickerRef = ref<PickerHandle | null>(null);
const permissionPickerRef = ref<PickerHandle | null>(null);

/** 会话底座：null = Zen 内置（API 模型），否则为本机 CLI；只展示真实探测到的 CLI */
const cliRuntimes = ref<Array<{ id: CliRuntimeId; label: string; path: string | null }>>([]);

onMounted(() => {
  void window.zen?.agent
    ?.cliRuntimes?.()
    .then((list) => {
      cliRuntimes.value = list;
    })
    .catch(() => undefined);
});

const baseName = computed(() => {
  const runtime = chatStore.sessionRuntimeCli;
  if (!runtime) {
    return t("chat.composer.base.builtin");
  }
  return cliRuntimes.value.find((item) => item.id === runtime)?.label ?? runtime;
});

function onBaseChange(value: unknown) {
  void chatStore.setSessionRuntimeCli(value === "builtin" ? null : (value as CliRuntimeId));
}

/** 账号：当前底座是已登录的 OAuth 供应商时才有可展示的账号（邮箱/套餐） */
const accountStatus = ref<ChatGptAuthStatus | null>(null);
const oauthProviderId = computed(() => {
  const provider = effectiveModel.value?.provider;
  if (chatStore.sessionRuntimeCli || provider?.authMode !== "chatgpt-oauth") {
    return null;
  }
  return provider.id;
});

watch(
  oauthProviderId,
  async (providerId) => {
    accountStatus.value = null;
    if (!providerId) {
      return;
    }
    try {
      accountStatus.value = (await window.zen?.models?.chatgptStatus?.(providerId)) ?? null;
    } catch {
      accountStatus.value = null;
    }
  },
  { immediate: true },
);

const accountLabel = computed(() => {
  const status = accountStatus.value;
  if (!status?.loggedIn) {
    return "";
  }
  return status.email || status.planType || "";
});

function openAccountSettings() {
  useSettingsStore().openSettings("models");
}

/** 这些面板在「更多选项」折叠里；先展开，等渲染出组件再开弹层 */
async function openAdvancedPicker(target: typeof modelPickerRef) {
  advancedOpen.value = true;
  await nextTick();
  target.value?.openPanel();
}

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
      void openAdvancedPicker(contextPickerRef);
      break;
    case "model":
      modelPickerRef.value?.openPanel();
      break;
    case "mode":
      // 权限模式已常驻工具栏，直接开它的弹层（无需先展开高级选项）
      permissionPickerRef.value?.openPanel();
      break;
  }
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

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  }
  if (bytes >= 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  }
  return `${bytes}B`;
}

/** 附件分两层展示：图片直接看缩略图，其它文件给信息行（名称 / 大小 / 打开 / 移除） */
const imageAttachments = computed(() => attachments.value.filter((att) => att.isImage));
const fileAttachments = computed(() => attachments.value.filter((att) => !att.isImage));

/** 图片缩略图点击：右栏预览该文件 */
function previewAttachment(att: { path: string }) {
  useRightPanelStore().revealFile(att.path);
}

/** 元素引用 chip 的悬浮明细：定位器 / 文本 / 选择器摘要 */
function formatElementLabel(mark: ComposerElementMark): string {
  return formatElementDetail(mark.ref);
}

/** 页面元素引用 chip 点击：在右栏定位命中源码文件（没有源码命中时只保留 tooltip） */
function revealElement(mark: ComposerElementMark) {
  const file = mark.ref.sourceFiles?.[0];
  if (file) {
    useRightPanelStore().revealFile(file);
  }
}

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
  <!-- 与消息区同一背板；输入面是一块深色圆角壳，内部上文本、下工具条。
       左侧与消息区共用 --chat-gutter 引导线槽，保持两列对齐（见 styles.css） -->
  <div class="flex-none bg-[var(--color-main-bg)] pl-[var(--chat-gutter)] pr-4 pb-4 pt-2">
    <div class="relative mx-auto max-w-[var(--chat-content-w)]">
      <!-- Agent 提问卡：贴在输入框上方，回答动作紧邻输入位置 -->
      <AskUserCard v-if="chatStore.pendingAsk" class="mb-2" />

      <!-- 本会话调用感知：Agent 用了哪些技能 / MCP 服务，弹出动效 tag -->
      <SkillUsageTags />

      <!-- 技能面板：技能目录带 panel.json 就渲染（自带 HTML 走沙箱 iframe，否则内置指标行） -->
      <SkillPanelHost />

      <!-- 语音授权引导（macOS 拒绝麦克风/识别授权时）：报错旁直接给系统设置入口 -->
      <div
        v-if="voicePermHint"
        class="mb-2 flex items-center gap-2 rounded-xl border border-[color-mix(in_srgb,var(--color-warn,#d97709)_35%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-warn,#d97709)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--color-mut)]"
      >
        <TriangleAlert :size="14" class="flex-none text-[var(--color-warn,#d97709)]" />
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

      <!-- 页面元素引用：与正文里的 `$el:名称` token 一一对应，悬浮 token 会点亮对应 chip -->
      <div
        v-if="elementMarks.length"
        class="mb-1.5 flex flex-wrap items-center gap-1.5"
        :aria-label="t('chat.composer.elementRefs')"
      >
        <button
          v-for="mark in elementMarks"
          :key="mark.id"
          type="button"
          class="flex h-7 max-w-[260px] items-center gap-1.5 rounded-lg border px-2 text-[12px] transition-colors"
          :class="
            hoveredAttachmentId === mark.id
              ? 'border-[color-mix(in_srgb,var(--color-accent)_45%,var(--color-line))] bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
              : 'border-[color-mix(in_srgb,var(--color-accent)_22%,var(--color-line))] bg-[var(--color-composer-surface)] text-[var(--color-txt)]'
          "
          :title="mark.ref.sourceFiles?.length ? t('chat.composer.elementReveal') : formatElementLabel(mark)"
          @click="revealElement(mark)"
        >
          <Globe class="size-3.5 shrink-0 text-[var(--color-accent)]" aria-hidden="true" />
          <span class="min-w-0 truncate">{{ mark.label }}</span>
        </button>
      </div>

      <!-- 附件区：图片给缩略图（能直接看清是哪张），其它文件给信息行，两类视觉上分开 -->
      <div v-if="attachments.length" class="mb-2 flex flex-col gap-1.5">
        <div v-if="imageAttachments.length" class="flex flex-wrap items-start gap-1.5">
          <div
            v-for="att in imageAttachments"
            :key="att.id"
            class="group/att relative size-[60px] overflow-hidden rounded-lg border transition-colors"
            :class="
              hoveredAttachmentId === att.id
                ? 'border-[var(--color-accent)]'
                : 'border-[var(--color-line)] hover:border-[var(--color-line-strong)]'
            "
          >
            <button
              type="button"
              class="block size-full"
              :title="`${att.name} · ${formatSize(att.size)}`"
              @click="previewAttachment(att)"
            >
              <img
                v-if="imageUrls.get(att.id)"
                :src="imageUrls.get(att.id)"
                :alt="att.name"
                class="size-full object-cover"
              >
              <span v-else class="grid size-full place-items-center bg-[var(--color-np-btn-bg)]">
                <ImagePlus class="size-4 text-[var(--color-dim)]" aria-hidden="true" />
              </span>
            </button>
            <span
              class="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-[color-mix(in_srgb,var(--color-side)_82%,transparent)] px-1 py-0.5 text-[10px] leading-tight text-[var(--color-txt)] opacity-0 transition-opacity group-hover/att:opacity-100"
            >
              {{ formatSize(att.size) }}
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              class="absolute right-0.5 top-0.5 size-[18px] rounded-md bg-[color-mix(in_srgb,var(--color-side)_82%,transparent)] text-[var(--color-txt)] opacity-0 transition-opacity hover:text-[var(--color-txt-strong)] focus-visible:opacity-100 group-hover/att:opacity-100"
              :aria-label="t('chat.removeAttachment')"
              :title="t('common.delete')"
              @click="removeAttachment(att.id)"
            >
              <X class="size-3" />
            </Button>
          </div>
        </div>

        <div v-if="fileAttachments.length" class="flex flex-wrap items-center gap-1.5">
          <div
            v-for="att in fileAttachments"
            :key="att.id"
            class="group/file flex h-7 max-w-[280px] items-center gap-1.5 rounded-lg border px-2 transition-colors"
            :class="
              hoveredAttachmentId === att.id
                ? 'border-[var(--color-accent)] bg-[var(--color-menu-active)]'
                : 'border-[var(--color-line)] bg-[var(--color-composer-surface)] hover:border-[var(--color-line-strong)]'
            "
          >
            <button
              type="button"
              class="flex min-w-0 items-center gap-1.5 text-[12px] text-[var(--color-txt)] hover:text-[var(--color-txt-strong)]"
              :title="att.path"
              @click="previewAttachment(att)"
            >
              <FileIcon :path="att.name" class="size-3.5 shrink-0" />
              <span class="min-w-0 truncate">{{ att.name }}</span>
            </button>
            <span class="flex-none text-[10px] tabular-nums text-[var(--color-dim)]">
              {{ formatSize(att.size) }}
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              class="size-[18px] flex-none rounded-md text-[var(--color-dim)] hover:text-[var(--color-txt-strong)]"
              :aria-label="t('chat.removeAttachment')"
              :title="t('common.delete')"
              @click="removeAttachment(att.id)"
            >
              <X class="size-3" />
            </Button>
          </div>
        </div>
      </div>

      <!-- 输入壳：细边框 + 圆角，聚焦或拖入文件时描边强调色 -->
      <div
        class="rounded-2xl border bg-[var(--color-composer-surface)] px-3 pb-2.5 pt-3 shadow-[var(--shadow-composer)] transition-colors focus-within:border-[color-mix(in_srgb,var(--color-accent)_45%,var(--color-line))]"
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

        <!-- 核心发送操作常驻；模式、权限等会话设置按需展开。 -->
        <div ref="bottomBarEl" class="mt-2 flex flex-col gap-1.5">
          <!-- 一行工具栏：左侧是「谁来执行」（底座 / 权限 / 账号）+ 附件入口，右侧是模型、辅助开关与发送 -->
          <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <div class="flex min-w-0 flex-wrap items-center gap-1">
              <!-- 会话底座：Zen 内置（API 模型）或本机已安装的 CLI；只列真实探测到的 CLI -->
              <DropdownMenu>
                <DropdownMenuTrigger as-child>
                  <Button
                    variant="ghost"
                    class="items-center rounded-lg text-[var(--color-txt-strong)] transition-colors hover:bg-[var(--color-menu-hover)]"
                    :class="isCompactBar ? 'size-7 justify-center' : 'h-7 gap-1 px-1.5 text-[12px]'"
                    :aria-label="t('chat.composer.base.label', { name: baseName })"
                    :title="t('chat.composer.base.hint', { name: baseName })"
                  >
                    <Bot class="size-4 flex-none text-[var(--color-mut)]" aria-hidden="true" />
                    <span v-if="!isCompactBar" class="max-w-[120px] truncate font-medium">{{ baseName }}</span>
                    <ChevronDown v-if="!isCompactBar" class="size-3 flex-none text-[var(--color-mut)]" aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" class="w-60">
                  <DropdownMenuRadioGroup
                    :model-value="chatStore.sessionRuntimeCli ?? 'builtin'"
                    @update:model-value="onBaseChange"
                  >
                    <DropdownMenuRadioItem value="builtin" class="gap-2">
                      {{ t("chat.composer.base.builtin") }}
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem
                      v-for="runtime in cliRuntimes"
                      :key="runtime.id"
                      :value="runtime.id"
                      :disabled="!runtime.path"
                      class="gap-2"
                    >
                      <span class="min-w-0 flex-1 truncate">{{ runtime.label }}</span>
                      <span v-if="!runtime.path" class="flex-none text-[11px] text-[var(--color-dim)]">
                        {{ t("chat.model.cliNotInstalled") }}
                      </span>
                    </DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>

              <PermissionPicker ref="permissionPickerRef" :compact="isCompactBar" />

              <!-- 账号：仅当当前底座是已登录的 OAuth 供应商时出现（邮箱/套餐取自真实登录态） -->
              <Button
                v-if="accountLabel"
                variant="ghost"
                class="items-center rounded-lg text-[var(--color-mut)] transition-colors hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)]"
                :class="isCompactBar ? 'size-7 justify-center' : 'h-7 gap-1 px-2'"
                :aria-label="t('chat.composer.account.label', { name: accountLabel })"
                :title="t('chat.composer.account.hint', { name: accountLabel })"
                @click="openAccountSettings"
              >
                <UserCircle class="size-4 flex-none" aria-hidden="true" />
                <span v-if="!isCompactBar" class="max-w-[120px] truncate text-[11px] font-normal">{{ accountLabel }}</span>
              </Button>

              <span class="mx-0.5 h-4 w-px flex-none bg-[var(--color-line)]" aria-hidden="true" />

              <input ref="fileInputEl" type="file" multiple class="hidden" @change="onPickFiles" />
              <Button
                variant="ghost"
                size="icon-sm"
                class="flex-none text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]"
                :aria-label="t('chat.addFile')"
                :title="t('chat.addFileTitle')"
                @click="openFilePicker"
              >
                <Plus class="size-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                class="flex-none text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]"
                :aria-label="t('chat.imageStudio.open')"
                :title="t('chat.imageStudio.open')"
                @click="imageStudioOpen = true"
              >
                <ImagePlus class="size-4" />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                class="h-7 gap-1 text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]"
                :aria-expanded="advancedOpen"
                :aria-label="t('chat.moreOptions')"
                :title="isCompactBar ? t('chat.moreOptions') : undefined"
                aria-controls="composer-advanced-options"
                @click="advancedOpen = !advancedOpen"
              >
                <span v-if="!isCompactBar">{{ t("chat.moreOptions") }}</span>
                <ChevronDown class="size-3.5 transition-transform" :class="advancedOpen ? 'rotate-180' : ''" />
              </Button>
            </div>

            <div class="flex min-w-0 flex-none items-center gap-1">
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
              />
              <ModelPicker ref="modelPickerRef" :compact="isCompactBar" />
              <Button
                variant="ghost"
                size="sm"
                class="h-7 gap-1 rounded-full border px-2 text-[12px]"
                :class="
                  chatStore.expertMode
                    ? 'border-[var(--color-accent)] bg-[var(--color-menu-active)] font-semibold text-[var(--color-accent)] shadow-[inset_0_0_0_1px_var(--color-accent)]'
                    : 'border-transparent text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]'
                "
                :aria-pressed="chatStore.expertMode"
                :aria-label="chatStore.expertMode ? t('chat.expertModeOn') : t('chat.expertMode')"
                :title="
                  chatStore.expertMode && sessionMode === 'plan'
                    ? t('chat.expertModePlanHint')
                    : t('chat.expertModeHint')
                "
                @click="chatStore.setExpertMode(!chatStore.expertMode)"
              >
                <UsersGroup class="size-3.5" aria-hidden="true" />
                {{ t("chat.expertMode") }}
              </Button>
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
                <Square v-if="voiceRecording" class="size-3.5" />
                <Mic v-else class="size-4" />
              </Button>
              <!-- 计划模式批准：以「批准执行」消息继续，main 侧切回互动模式 -->
              <Button
                v-if="showPlanApproval"
                variant="ghost"
                class="h-7 items-center gap-1 rounded-lg px-2 text-[11px] text-[var(--color-accent)] transition-colors hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)]"
                :aria-label="t('session-mode.sessionMode.plan.approve')"
                :title="t('session-mode.sessionMode.plan.approveTitle')"
                @click="chatStore.approvePlan()"
              >
                <Check class="size-3.5" aria-hidden="true" />
                {{ t("session-mode.sessionMode.plan.approve") }}
              </Button>
              <!-- 发送按钮位即运行状态位：运行中变停止，暂停时变继续 -->
              <Button
                v-if="isRunning || isPaused"
                variant="ghost"
                class="flex size-[30px] items-center justify-center rounded-full bg-[var(--color-send-empty)] text-[var(--color-send-fg)] transition-colors hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)]"
                :aria-label="isPaused ? t('chat.resume') : t('chat.stop')"
                :title="isPaused ? t('chat.resume') : t('chat.stop')"
                @click="isPaused ? chatStore.resume() : chatStore.cancel()"
              >
                <Play v-if="isPaused" class="size-4" />
                <Square v-else class="size-3.5" />
              </Button>
              <Button
                v-else
                variant="ghost"
                class="flex size-[30px] items-center justify-center rounded-full disabled:opacity-45"
                :class="
                  canSend
                    ? 'bg-[var(--color-accent)] text-[var(--color-accent-fg)] hover:opacity-90'
                    : 'bg-[var(--color-send-empty)] text-[var(--color-send-fg)]'
                "
                :disabled="!canSend"
                :aria-label="isPreparing ? t('chat.bubble.thinking') : t('chat.send')"
                @click="sendMessage()"
              >
                <LoaderCircle v-if="isPreparing" class="size-4 animate-spin" />
                <ArrowUp v-else class="size-4" />
              </Button>
            </div>
          </div>

          <!-- 展开后按任务配置和环境信息分组。 -->
          <div
            v-if="advancedOpen"
            id="composer-advanced-options"
            class="flex min-w-0 flex-wrap items-center justify-between gap-1 border-t border-[var(--color-line-soft)] pt-1.5"
          >
            <div class="flex min-w-0 flex-wrap items-center gap-1">
              <PromptPicker :compact="isCompactBar" />
              <SessionModePicker :compact="isCompactBar" />
              <WorkspacePicker :compact="isCompactBar" />
              <ComposerBranchPicker :compact="isCompactBar" />
              <!-- 会话目标（Goals 目标模式）：无目标=设定入口，有目标=摘要 chip -->
              <GoalChip />
            </div>
            <div class="flex flex-none items-center gap-1">
              <Button
                variant="ghost"
                class="items-center rounded-lg text-[var(--color-mut)] transition-colors hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)]"
                :class="isCompactBar ? 'size-7 justify-center' : 'h-7 gap-1 px-2'"
                :aria-label="t('chat.workflows')"
                :title="t('chat.workflows')"
                @click="emit('openWorkflow')"
              >
                <Workflow class="size-4" aria-hidden="true" />
                <span v-if="!isCompactBar" class="text-[11px] font-normal">{{ t('chat.workflows') }}</span>
              </Button>
              <ContextUsagePicker ref="contextPickerRef" :compact="isCompactBar" />
            </div>
          </div>
        </div>
      </div>

      <div
        class="mt-1.5 flex h-4 items-center justify-center text-[11px] text-[var(--color-dim)]"
      >
        {{ t("chat.aiDisclaimer") }}
      </div>

      <div
        v-if="triggers.open.value"
        ref="triggerListEl"
        class="absolute inset-x-0 bottom-[calc(100%+6px)] z-20 flex max-h-[300px] flex-col overflow-hidden rounded-xl border border-[var(--color-line-strong)] bg-[var(--color-popover)] shadow-[var(--shadow-menu)]"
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
            <span class="rounded-full bg-[var(--color-chip-bg)] px-1.5 text-[10px] font-normal tabular-nums text-[var(--color-dim)]">
              {{ category.count }}
            </span>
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
            <span
              v-if="item.uploaded"
              class="shrink-0 rounded-full border border-[var(--color-line-strong)] px-1.5 text-[10px] leading-4 text-[var(--color-dim)]"
            >
              {{ t("chat.uploaded") }}
            </span>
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

      <ImageStudioDialog v-model:open="imageStudioOpen" @insert="onImageInsert" />
    </div>
  </div>
</template>
