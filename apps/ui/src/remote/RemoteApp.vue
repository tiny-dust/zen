<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import {
  IconAlertTriangle as AlertTriangle,
  IconArchive as Archive,
  IconArrowLeft as ArrowLeft,
  IconArrowUp as ArrowUp,
  IconBell as Bell,
  IconChevronRight as ChevronRight,
  IconDownload as Download,
  IconPlugConnected as PlugConnected,
  IconPlus as Plus,
  IconRefresh as RefreshCw,
} from "@tabler/icons-vue";
import { computed, nextTick, onMounted, onUnmounted, shallowRef, useTemplateRef, watch } from "vue";

import zenLogo from "@/assets/agent-logos/zen.png";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import MessageBody from "./MessageBody.vue";
import { pinToBottom } from "./scroll";
import RemoteAskInbox from "./RemoteAskInbox.vue";
import RemoteComposerTools from "./RemoteComposerTools.vue";
import RemoteTabBar from "./RemoteTabBar.vue";
import RemoteTasks from "./RemoteTasks.vue";
import RemoteToolParts from "./RemoteToolParts.vue";
import { pairingStore } from "./pairingStore";
import { appUpdate, checkAppUpdate, installAppUpdate, postponeUpdate } from "./appUpdate";
import { clearAsk, notifyAsk, notifyAskActions, notifyGranted, notifyPermission, onNotifyAction } from "./notify";
import { remoteCopy } from "./copy";
import { relayOrigin, useRemote } from "./useRemote";

const remote = useRemote(pairingStore);
const factoryRelay = import.meta.env.VITE_VELA_RELAY_URL?.trim() || "";
const relay = shallowRef(factoryRelay);
const showRelay = shallowRef(!relay.value);
const code = shallowRef("");
const pairCode = computed(() => code.value.normalize("NFKC").replace(/[\s-]/g, ""));
const validCode = computed(() => /^\d{8}$/.test(pairCode.value));
const codeTouched = shallowRef(false);
const codeInvalid = computed(() => !!code.value && !validCode.value &&
  (codeTouched.value || /\D/.test(pairCode.value) || pairCode.value.length > 8));
const draft = shallowRef("");
// 等本机配对读取完成后再选择更新源。出厂地址只用于首次启动检查，输入框中的草稿不发请求。
let updateStarted = false;
watch([remote.pairingOrigin, remote.loading], ([origin, loading], [previous]) => {
  if (updateStarted ? origin === previous : loading) return;
  let source = origin;
  if (!updateStarted && !source && factoryRelay) {
    try { source = relayOrigin(factoryRelay); } catch { /* 无效出厂地址不检查更新 */ }
  }
  updateStarted = true;
  void checkAppUpdate(source);
}, { flush: "sync" });
onUnmounted(() => void checkAppUpdate(null));

async function pair() {
  codeTouched.value = true;
  if (!validCode.value || !relay.value.trim() || remote.busy.value) return;
  if (await remote.pair(relay.value, pairCode.value)) {
    code.value = "";
    codeTouched.value = false;
  }
}

async function disconnect() {
  await remote.disconnect();
  if (!remote.paired.value) draft.value = "";
}
const timeline = useTemplateRef<HTMLElement>("timeline");
const view = computed(() => !remote.paired.value ? "pair" : remote.selectedId.value ? "conversation" : "sessions");
const statusLabel = computed(() => !remote.online.value ? "设备离线" : !remote.connected.value ? "正在同步" : "已连接");
const canSend = computed(() => remote.online.value && !remote.busy.value && Boolean(draft.value.trim()));
const sticky = shallowRef(true); // 用户在底部附近时才自动跟随新消息
const unread = shallowRef(0);
const draftForSession = computed(() => (remote.selectedId.value ? remote.drafts.value[remote.selectedId.value] ?? "" : ""));

watch(draftForSession, (text) => {
  if (text !== draft.value) draft.value = text;
}, { immediate: true });

let releasePin: (() => void) | null = null;
function stickToLatest() {
  releasePin?.();
  const box = timeline.value;
  // 消息体才是真正长高的元素，容器高度固定，观察它不会触发。
  const body = box?.querySelector<HTMLElement>(".remote-timeline-body") ?? box;
  releasePin = pinToBottom(box, { content: body, isPinned: () => sticky.value });
}

watch(() => remote.selectedId.value, () => {
  draft.value = draftForSession.value;
  archiveConfirm.value = false;
  pickedModel.value = null;
  sticky.value = true;
  unread.value = 0;
  void nextTick(stickToLatest);
});

function updateDraft(value: string | number) {
  const text = String(value ?? "");
  draft.value = text;
  remote.setDraft(text);
}

function onScroll() {
  const el = timeline.value;
  if (!el) return;
  const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
  sticky.value = distance < 80;
  if (sticky.value) unread.value = 0;
}

function jumpToBottom() {
  sticky.value = true;
  unread.value = 0;
  void nextTick(stickToLatest);
}

async function send() {
  const id = remote.selectedId.value;
  const original = draft.value;
  if (!id || !canSend.value || !(await remote.send(original.trim()))) return;
  // 请求完成时可能已切到另一会话，只清理这次实际发出的草稿。
  if (remote.drafts.value[id] !== original) return;
  remote.clearDraft(id);
  if (remote.selectedId.value === id) jumpToBottom();
}

function onEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void send();
}

watch(() => remote.messages.value, async () => {
  if (!sticky.value) {
    unread.value += 1;
    return;
  }
  await nextTick();
  stickToLatest();
});

const askReply = shallowRef("");
const askSelected = shallowRef<string[]>([]);

watch(() => remote.currentAsk.value?.askId, () => {
  askReply.value = "";
  askSelected.value = [];
});

async function answerOption(option: string) {
  const ask = remote.currentAsk.value;
  if (!ask || remote.busy.value) return;
  if (ask.multiple) {
    askSelected.value = askSelected.value.includes(option)
      ? askSelected.value.filter((item) => item !== option)
      : [...askSelected.value, option];
    return;
  }
  await remote.answerAsk(option);
}

async function submitAsk() {
  const ask = remote.currentAsk.value;
  if (!ask || remote.busy.value) return;
  if (ask.multiple) {
    if (askSelected.value.length) await remote.answerAsk(askSelected.value);
    return;
  }
  const text = askReply.value.trim();
  if (text) await remote.answerAsk(text);
}

const notified = new Set<string>();
watch(() => remote.asks.value, async (list) => {
  for (const ask of list) {
    if (notified.has(ask.askId)) continue;
    notified.add(ask.askId);
    // 正在看这个会话时不需要打扰；其余情况（后台/别的会话）从通知栏提醒。
    if (ask.sessionId === remote.selectedId.value && document.visibilityState === "visible") continue;
    const quick = !ask.multiple && !ask.allowFreeText && ask.options.length > 1 && ask.options.length <= 3;
    const payload = { id: ask.askId, title: "Vela 需要你的选择", body: ask.question.slice(0, 120) };
    if (quick) await notifyAskActions(payload, ask.options.map((option) => ({ id: option, label: option.slice(0, 24) })));
    else await notifyAsk(payload);
  }
}, { deep: false });

let notificationListener: Promise<() => void> | undefined;
onMounted(() => {
  // 不在启动时申请通知权限：MIUI/澎湃会把「启动即索权」当成敏感权限拦截。
  notificationListener = onNotifyAction(async ({ askId, actionId }) => {
    const ask = remote.asks.value.find((item) => item.askId === askId);
    if (!ask) return;
    await remote.selectSession(ask.sessionId);
    await remote.answerAsk(actionId, askId);
    await clearAsk(askId);
  });
});

onUnmounted(() => {
  releasePin?.();
  void notificationListener?.then((off) => off());
});

const tab = shallowRef<"common" | "workspace" | "tasks" | "asks" | "settings">("common");
const tabs = computed(() => [
  { id: "common", label: "公共区" },
  { id: "workspace", label: "工作区" },
  { id: "tasks", label: remoteCopy.tasks.tab },
  { id: "asks", label: "问询", badge: remote.asks.value.length },
  { id: "settings", label: "设置" },
]);

/** 归档入口走会话详情的确认条：选中会话后才出现，只读设备不显示。 */
const archiveConfirm = shallowRef(false);

/** 真实工作区（桌面已登记，不含公共区）：下拉筛选与新建会话共用同一份数据。 */
const workspaceOptions = computed(() => remote.workspaceOptions.value);

/** 工作区 Tab 只能筛真实工作区；目标失效时切到仍存在的第一个，没有就置空，绝不回落公共区。 */
function ensureWorkspace() {
  if (workspaceOptions.value.some((workspace) => workspace.id === remote.workspaceId.value)) return;
  remote.workspaceId.value = workspaceOptions.value[0]?.id ?? "";
}

/**
 * 新建会话：先选目录（当前只支持桌面已登记的工作区），确认后才发创建请求。
 * 取消不发请求；选中的工作区在刷新后消失时提示并禁用确认，不静默换成公共区。
 */
const newSessionOpen = shallowRef(false);
const newSessionWorkspace = shallowRef("");
const pickedWorkspaceMissing = computed(() =>
  Boolean(newSessionWorkspace.value) &&
  !workspaceOptions.value.some((workspace) => workspace.id === newSessionWorkspace.value),
);
const canCreateSession = computed(() =>
  remote.online.value && !remote.busy.value &&
  Boolean(newSessionWorkspace.value) && !pickedWorkspaceMissing.value,
);

function openNewSession() {
  newSessionWorkspace.value = "";
  newSessionOpen.value = true;
}

function cancelNewSession() {
  newSessionOpen.value = false;
  newSessionWorkspace.value = "";
}

async function confirmNewSession() {
  if (!canCreateSession.value) return;
  if (await remote.createSession(newSessionWorkspace.value)) cancelNewSession();
}

watch(tab, (next) => {
  if (next === "common") remote.workspaceId.value = "common";
  if (next === "workspace") ensureWorkspace();
  // 进入任务页才拉任务列表；离开时收起详情，避免下次进来看见上次的任务（两个分类都收起）。
  if (next === "tasks") void remote.refreshTasks();
  else {
    remote.leaveTask();
    remote.leaveWorkItem();
  }
  archiveConfirm.value = false;
  cancelNewSession();
});

/** 离开会话列表（进入某个会话 / 配对页）时收起新建弹层，避免选择残留到下次。 */
watch(view, (next) => {
  if (next !== "sessions") cancelNewSession();
});

watch(workspaceOptions, () => {
  if (tab.value === "workspace") ensureWorkspace();
});

/** 任务详情借用会话页的返回按钮与标题，不新增一层导航。 */
const taskDetailOpen = computed(() => view.value === "sessions" && tab.value === "tasks" && Boolean(remote.taskSelectedId.value));
/** 飞书任务详情同样复用返回按钮与标题，保持任务页只有一层详情。 */
const workDetailOpen = computed(() => view.value === "sessions" && tab.value === "tasks" && Boolean(remote.workSelectedId.value));
/** 关联会话在本机会话列表里可见才给跳转；不可见时只显示说明，不提供死按钮。 */
const workSessionAvailable = computed(() => {
  const session = remote.workDetail.value?.session;
  if (!session) return false;
  return remote.sessions.value.some((item) => item.id === session.sessionId && item.state !== "archived");
});
const showBack = computed(() => view.value === "conversation" || taskDetailOpen.value || workDetailOpen.value);
const backLabel = computed(() => {
  if (workDetailOpen.value) return remoteCopy.tasks.feishu.back;
  if (taskDetailOpen.value) return remoteCopy.tasks.back;
  return "返回会话列表";
});
const headerTitle = computed(() => {
  if (view.value === "pair") return "连接设备";
  if (workDetailOpen.value) return remote.workDetail.value?.item.title || remoteCopy.tasks.feishu.detailTitle;
  if (taskDetailOpen.value) return remote.taskDetail.value?.task.title || remoteCopy.tasks.detailTitle;
  if (view.value === "conversation") return remote.selected.value?.title || "会话";
  return remote.deviceName.value || "会话";
});

function goBack() {
  if (workDetailOpen.value) remote.leaveWorkItem();
  else if (taskDetailOpen.value) remote.leaveTask();
  else remote.leaveSession();
}

/** 飞书详情里的「查看会话」：复用现有会话详情页；会话不在当前工作区时先切回公共区。 */
async function openWorkSession(sessionId: string) {
  if (!remote.visibleSessions.value.some((item) => item.id === sessionId)) remote.workspaceId.value = "common";
  remote.leaveWorkItem();
  await remote.selectSession(sessionId);
}

/** 记忆表单保存：结果回传给子组件决定是否收起，失败原因就地显示。 */
async function saveWorkMemory(input: Parameters<typeof remote.saveWorkMemory>[0], done: (ok: boolean) => void) {
  done(await remote.saveWorkMemory(input));
}

async function archiveCurrent() {
  const id = remote.selectedId.value;
  if (!id) return;
  // 成功后服务端已移除会话，这里只负责收起确认条；失败保持页面与确认条。
  if (await remote.archiveSession(id)) archiveConfirm.value = false;
}

const inboxItems = computed(() => remote.asks.value.map((ask) => ({
  askId: ask.askId,
  sessionId: ask.sessionId,
  sessionTitle: remote.sessions?.value?.find?.((session: { id: string; title?: string }) => session.id === ask.sessionId)?.title,
  question: ask.question,
  options: ask.options,
  allowFreeText: ask.allowFreeText,
  multiple: ask.multiple,
})));

async function answerFromInbox(payload: { askId: string; answer: string | string[] }) {
  await remote.answerAsk(payload.answer, payload.askId);
}

async function openAskSession(sessionId: string) {
  const session = remote.visibleSessions?.value?.find?.((item: { id: string }) => item.id === sessionId);
  if (!session) remote.workspaceId.value = "common";
  await remote.selectSession(sessionId);
}

const notifyBusy = shallowRef(false);
const notifyLabel = shallowRef("开启通知");
async function enableNotifications() {
  if (notifyBusy.value) return;
  notifyBusy.value = true;
  const granted = await notifyPermission();
  notifyLabel.value = granted ? "通知已开启" : "通知被拒绝，请在系统设置中允许";
  notifyBusy.value = false;
}
onMounted(async () => {
  // 只查询已有授权，不弹系统对话框。
  if (await notifyGranted()) notifyLabel.value = "通知已开启";
});

const pickedModel = shallowRef<{ providerId: string; modelId: string } | null>(null);
const currentModelLabel = computed(() => {
  const picked = pickedModel.value;
  if (!picked) return null;
  return remote.catalog.value.models.find((item) => item.providerId === picked.providerId && item.modelId === picked.modelId) ?? null;
});

/** 技能与 MCP 以桌面同款 token 内联进正文，Agent 从正文解析，无需新增协议。 */
function insertToken({ token }: { token: string }) {
  updateDraft(`${draft.value}${draft.value && !draft.value.endsWith(" ") ? " " : ""}${token}`);
}

async function setModelFromTool({ providerId, modelId }: { providerId: string; modelId: string }) {
  const id = remote.selectedId.value;
  if (await remote.setModel(providerId, modelId) && remote.selectedId.value === id) {
    pickedModel.value = { providerId, modelId };
  }
}

function messageTime(createdAt?: string) {
  if (!createdAt) return "";
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function sessionTime(updatedAt?: string) {
  if (!updatedAt) return "";
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function sessionDotClass(state?: string) {
  if (state === "running" || state === "busy") return "is-busy";
  if (state === "idle") return "is-idle";
  return "";
}

const workspaceName = computed(() => {
  const id = remote.workspaceId.value;
  if (id === "common") return "公共区";
  return remote.workspaces.value.find((workspace) => workspace.id === id)?.name ?? "工作区";
});

/** Agent 名只来自中继已下发的事实：助手消息固定是 Vela；项目名取会话所属工作区。 */
const agentName = "Vela";
const headerSubtitle = computed(() => {
  if (view.value !== "conversation") return "";
  const workspace = remote.workspaces.value.find(
    (item) => item.id === (remote.selected.value?.workspaceId ?? "common"),
  );
  return workspace ? `${agentName} · ${workspace.name}` : agentName;
});

/** 上下文占比：只有桌面给了真实 token 与真实窗口才显示，否则整块不渲染。 */
const contextLabel = computed(() => {
  const percent = remote.contextPercent.value;
  return percent == null ? "" : remoteCopy.parts.context.replace("{percent}", String(percent));
});
const contextTitle = computed(() => {
  const current = remote.usage.value;
  if (!current) return "";
  return remoteCopy.parts.contextTitle
    .replace("{used}", current.inputTokens.toLocaleString("zh-CN"))
    .replace("{limit}", current.contextWindow.toLocaleString("zh-CN"));
});
</script>

<template>
  <div class="remote-shell">
    <header class="remote-header remote-glass">
      <div class="remote-heading">
        <Button v-if="showBack" variant="ghost" size="icon-lg" :aria-label="backLabel" @click="goBack">
          <ArrowLeft />
        </Button>
        <div class="remote-title-group">
          <h1>{{ headerTitle }}</h1>
          <p v-if="headerSubtitle" class="remote-head-sub">{{ headerSubtitle }}</p>
        </div>
      </div>
      <div class="remote-head-actions">
        <span v-if="view === 'conversation' && contextLabel" class="remote-head-context" :title="contextTitle">{{ contextLabel }}</span>
        <span v-if="view !== 'pair'" class="remote-head-status" :class="{ 'is-offline': !remote.online.value }" role="status" aria-live="polite">
          <span class="remote-head-dot" aria-hidden="true"></span>{{ statusLabel }}
        </span>
        <!-- 归档入口只给可写设备的会话详情，只读设备看不到。 -->
        <Button
          v-if="view === 'conversation' && !remote.readOnly.value"
          variant="ghost"
          size="icon-lg"
          :aria-label="remoteCopy.archive.action"
          :disabled="remote.busy.value"
          @click="archiveConfirm = true"
        >
          <Archive />
        </Button>
        <Button v-if="view !== 'pair'" variant="ghost" size="icon-lg" aria-label="刷新连接" :disabled="remote.loading.value" @click="remote.start">
          <RefreshCw />
        </Button>
      </div>
    </header>

    <div
      v-if="view !== 'pair' && remote.readOnly.value"
      class="flex flex-none items-center gap-2 border-b border-[var(--color-line-soft)] bg-[var(--color-side-sel)] px-4 py-2 text-[12px] text-[var(--color-mut)]"
      role="status"
      aria-live="polite"
    >
      <span class="inline-block size-1.5 flex-none rounded-full bg-[var(--color-accent)]" aria-hidden="true"></span>
      <span class="min-w-0 flex-1">{{ remote.accessKnown.value
        ? remoteCopy.app.readOnlyBanner
        : remote.accessSyncState.value === "unknown" ? remoteCopy.app.accessUnknown : remoteCopy.app.accessPending }}</span>
      <Button
        v-if="!remote.accessKnown.value && remote.accessSyncState.value === 'unknown'"
        variant="ghost"
        size="sm"
        class="flex-none"
        @click="remote.retryAccess()"
      >
        {{ remoteCopy.app.accessRetry }}
      </Button>
    </div>
    <div
      v-if="view !== 'pair' && remote.accessNotice.value"
      class="flex flex-none items-center gap-2 bg-[var(--color-danger-bg)] px-4 py-2 text-[12px] text-[var(--color-danger-fg)]"
      role="alert"
    >
      <span>{{ remote.accessNotice.value }}</span>
    </div>

    <div
      v-if="view === 'conversation' && archiveConfirm"
      class="remote-archive"
      role="alertdialog"
      aria-labelledby="remote-archive-title"
      aria-describedby="remote-archive-body"
    >
      <div class="remote-archive-copy">
        <p id="remote-archive-title" class="remote-archive-title">{{ remoteCopy.archive.confirmTitle }}</p>
        <p class="remote-archive-name">{{ remote.selected.value?.title || '未命名会话' }}</p>
        <p id="remote-archive-body" class="remote-archive-body">{{ remoteCopy.archive.confirmBody }}</p>
      </div>
      <div class="remote-archive-actions">
        <Button size="sm" :disabled="remote.busy.value" @click="archiveCurrent">{{ remoteCopy.archive.confirm }}</Button>
        <Button variant="ghost" size="sm" :disabled="remote.busy.value" @click="archiveConfirm = false">{{ remoteCopy.archive.cancel }}</Button>
      </div>
    </div>

    <div
      v-if="newSessionOpen"
      class="remote-new-session-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="remote-new-session-title"
    >
      <p id="remote-new-session-title" class="remote-new-session-title">{{ remoteCopy.sessions.title }}</p>
      <p class="remote-new-session-hint">{{ remoteCopy.sessions.hint }}</p>
      <p class="remote-new-session-note">{{ remoteCopy.sessions.hintDetail }}</p>
      <ul v-if="workspaceOptions.length" class="remote-new-session-list">
        <li v-for="workspace in workspaceOptions" :key="workspace.id">
          <Button
            variant="outline"
            class="remote-new-session-option"
            :aria-pressed="newSessionWorkspace === workspace.id"
            :class="{ 'is-picked': newSessionWorkspace === workspace.id }"
            :disabled="remote.busy.value"
            @click="newSessionWorkspace = workspace.id"
          >{{ workspace.name }}</Button>
        </li>
      </ul>
      <p v-else class="remote-new-session-note">{{ remoteCopy.sessions.noWorkspace }}</p>
      <p v-if="pickedWorkspaceMissing" class="remote-new-session-warn" role="alert">{{ remoteCopy.sessions.workspaceGone }}</p>
      <div class="remote-new-session-actions">
        <Button size="sm" :disabled="!canCreateSession" @click="confirmNewSession">
          {{ remote.busy.value ? remoteCopy.sessions.creating : remoteCopy.sessions.create }}
        </Button>
        <Button variant="ghost" size="sm" :disabled="remote.busy.value" @click="cancelNewSession">{{ remoteCopy.sessions.cancel }}</Button>
      </div>
    </div>

    <div v-if="appUpdate.next.value" class="remote-update" role="alert">
      <div class="remote-update-text">
        <strong>有新版本 {{ appUpdate.next.value.versionName }}</strong>
        <span v-if="appUpdate.busy.value">正在下载 {{ appUpdate.percent.value ?? 0 }}%</span>
        <span v-else-if="appUpdate.error.value">{{ appUpdate.error.value }}</span>
        <span v-else>{{ appUpdate.next.value.notes || '更新后可继续使用远程功能。' }}</span>
      </div>
      <Button size="sm" :disabled="appUpdate.busy.value" @click="installAppUpdate">更新</Button>
      <Button variant="ghost" size="sm" :disabled="appUpdate.busy.value" @click="postponeUpdate">以后</Button>
    </div>

    <main class="remote-main">
      <div v-if="remote.error.value" class="remote-error" role="alert">
        <span>{{ remote.error.value }}</span>
        <Button v-if="view !== 'pair'" variant="ghost" size="sm" :disabled="remote.loading.value || remote.busy.value" @click="remote.start">重试</Button>
      </div>

      <section v-if="remote.loading.value && !remote.paired.value" class="remote-center" role="status">
        <p>正在检查连接…</p>
      </section>

      <section v-else-if="view === 'pair'" class="remote-center remote-pair">
        <div class="remote-mark" aria-hidden="true">V</div>
        <h2>在手机上继续对话</h2>
        <p>在桌面端的「设置 → 手机远程」生成配对码。</p>
        <form class="remote-pair-form" @submit.prevent="pair">
          <label for="remote-code">一次性配对码</label>
          <Input id="remote-code" v-model="code" type="text" inputmode="numeric" autocomplete="one-time-code" :enterkeyhint="relay.trim() ? 'go' : 'next'"
            :aria-invalid="codeInvalid" :aria-describedby="codeInvalid ? 'remote-code-error' : undefined"
            placeholder="8 位数字" :disabled="remote.busy.value" @blur="codeTouched = true" />
          <span v-if="codeInvalid" id="remote-code-error" role="alert">请输入 8 位数字，可包含空格或短横线。</span>
          <template v-if="showRelay">
            <label for="remote-relay">中继地址（与桌面端相同）</label>
            <Input id="remote-relay" v-model="relay" inputmode="url" placeholder="https://relay.example.com" autocapitalize="none" autocomplete="url" spellcheck="false" :disabled="remote.busy.value" />
          </template>
          <Button v-else variant="ghost" type="button" @click="showRelay = true">更换中继地址</Button>
          <Button size="lg" type="submit" :disabled="remote.busy.value || !relay.trim() || !validCode">{{ remote.busy.value ? '正在配对…' : '连接设备' }}</Button>
        </form>
      </section>

      <template v-else>
        <section v-if="view === 'sessions' && tab === 'asks'" class="remote-inbox" aria-label="问询">
          <RemoteAskInbox
            :asks="inboxItems"
            :busy="remote.busy.value"
            :read-only="remote.readOnly.value"
            @answer="answerFromInbox"
            @open="openAskSession"
          />
        </section>

        <section v-else-if="view === 'sessions' && tab === 'settings'" class="remote-settings" aria-label="设置">
          <article class="remote-card">
            <header class="remote-card-head">
              <span class="remote-card-icon" aria-hidden="true"><PlugConnected /></span>
              <h2>连接</h2>
            </header>
            <p class="remote-card-value">{{ remote.deviceName.value || '未命名设备' }}</p>
            <p class="remote-meta">{{ statusLabel }}</p>
            <p v-if="remote.pairingOrigin.value" class="remote-meta remote-mono">{{ remote.pairingOrigin.value }}</p>
          </article>

          <article class="remote-card">
            <header class="remote-card-head">
              <span class="remote-card-icon" aria-hidden="true"><Bell /></span>
              <h2>通知</h2>
            </header>
            <p class="remote-meta">Agent 提问或任务完成时提醒，仅在你没看这个会话时推送。</p>
            <Button variant="outline" class="remote-card-action" :disabled="notifyBusy" @click="enableNotifications">{{ notifyLabel }}</Button>
          </article>

          <article class="remote-card">
            <header class="remote-card-head">
              <span class="remote-card-icon" aria-hidden="true"><Download /></span>
              <h2>版本</h2>
            </header>
            <p class="remote-meta">Vela {{ appUpdate.current.value || '1.2' }}{{ appUpdate.next.value ? ` · 可更新到 ${appUpdate.next.value.versionName}` : '' }}</p>
            <Button variant="outline" class="remote-card-action" @click="checkAppUpdate(remote.pairingOrigin.value)">检查更新</Button>
          </article>

          <article class="remote-card remote-card--danger">
            <header class="remote-card-head">
              <span class="remote-card-icon" aria-hidden="true"><AlertTriangle /></span>
              <h2>危险区</h2>
            </header>
            <p class="remote-meta">解除配对会清除本机配对记录与草稿，需要重新输入桌面端生成的配对码。</p>
            <Button variant="outline" class="remote-switch" :disabled="remote.busy.value || remote.loading.value" @click="disconnect">解除配对</Button>
          </article>
        </section>

        <section v-else-if="view === 'sessions' && tab === 'tasks'" class="remote-tasks-page" aria-label="任务">
          <RemoteTasks
            :tasks="remote.tasks.value"
            :detail="remote.taskDetail.value"
            :selected-id="remote.taskSelectedId.value"
            :loading="remote.tasksLoading.value"
            :busy="remote.taskBusy.value"
            :error="remote.taskError.value"
            :online="remote.online.value"
            :read-only="remote.readOnly.value"
            :access-unknown="!remote.accessKnown.value"
            :work-items="remote.workItems.value"
            :work-detail="remote.workDetail.value"
            :work-selected-id="remote.workSelectedId.value"
            :work-loading="remote.workItemsLoading.value"
            :work-more-loading="remote.workMoreLoading.value"
            :work-error="remote.workError.value"
            :work-error-code="remote.workErrorCode.value"
            :work-next-cursor="remote.workNextCursor.value"
            :work-auto="remote.workAuto.value"
            :work-filter="remote.workFilter.value"
            :work-notice="remote.workNotice.value"
            :work-busy="remote.workBusy.value"
            :work-memory="remote.workMemory.value"
            :work-memory-loading="remote.workMemoryLoading.value"
            :work-memory-busy="remote.workMemoryBusy.value"
            :work-memory-error="remote.workMemoryError.value"
            :work-memory-saved="remote.workMemorySaved.value"
            :work-session-available="workSessionAvailable"
            @refresh="remote.refreshTasks"
            @open="remote.openTask"
            @back="remote.leaveTask"
            @start="remote.startTask"
            @accept="remote.acceptTask"
            @refresh-work="remote.refreshWorkItems"
            @load-more-work="remote.loadMoreWorkItems"
            @filter-work="remote.setWorkFilter"
            @open-work="remote.openWorkItem"
            @back-work="remote.leaveWorkItem"
            @open-session="openWorkSession"
            @complete-work="remote.completeWorkItem"
            @set-work-kind="remote.setWorkItemKind"
            @delete-work="remote.deleteWorkItem"
            @refresh-memory="remote.refreshWorkMemory"
            @save-memory="saveWorkMemory"
            @remove-memory="remote.removeWorkMemory"
          />
        </section>

        <section v-else-if="view === 'sessions' && (tab === 'common' || tab === 'workspace')" class="remote-sessions" aria-label="会话列表">
          <div class="remote-context">
            <div class="remote-context-copy">
              <p class="remote-context-eyebrow">{{ tab === 'common' ? '会话' : '工作区' }}</p>
              <h2 class="remote-context-title">{{ workspaceName }}</h2>
              <p class="remote-context-meta">{{ remote.visibleSessions.value.length }} 个会话 · {{ statusLabel }}</p>
            </div>
            <Button v-if="!remote.readOnly.value" class="remote-new-session" size="lg" :disabled="!remote.online.value || remote.busy.value" @click="openNewSession">
              <Plus aria-hidden="true" />
              <span>新建会话</span>
            </Button>
          </div>

          <div v-if="tab === 'workspace'" class="remote-workspace-filter">
            <Select v-model="remote.workspaceId.value">
              <SelectTrigger :aria-label="remoteCopy.sessions.selectWorkspace"><SelectValue :placeholder="remoteCopy.sessions.selectWorkspace" /></SelectTrigger>
              <SelectContent>
                <SelectItem v-for="workspace in workspaceOptions" :key="workspace.id" :value="workspace.id">{{ workspace.name }}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <p v-if="!remote.visibleSessions.value.length" class="remote-empty">
            {{ !remote.online.value
              ? '设备离线，恢复连接后会自动加载会话。'
              : tab === 'common'
                ? '公共区还没有会话，点右上角新建一个开始。'
                : workspaceOptions.length ? remoteCopy.sessions.workspaceEmpty : remoteCopy.sessions.noWorkspace }}
          </p>
          <ul v-else class="remote-session-list">
            <li v-for="session in remote.visibleSessions.value" :key="session.id" class="remote-session-item">
              <Button variant="ghost" class="remote-session" @click="remote.selectSession(session.id)">
                <span class="remote-session-copy">
                  <span class="remote-session-title">{{ session.title || '未命名会话' }}</span>
                  <span class="remote-session-meta">
                    <span class="remote-session-dot" :class="sessionDotClass(session.state)" aria-hidden="true"></span>
                    <span>{{ session.state || '会话' }}</span>
                    <template v-if="session.updatedAt">
                      <span aria-hidden="true">·</span>
                      <span class="remote-session-time">{{ sessionTime(session.updatedAt) }}</span>
                    </template>
                  </span>
                </span>
                <ChevronRight class="remote-session-chevron" aria-hidden="true" />
              </Button>
            </li>
          </ul>
        </section>

        <section v-else class="remote-conversation" aria-label="对话">
          <div ref="timeline" class="remote-timeline" data-select-text @scroll.passive="onScroll">
            <div class="remote-timeline-top">
              <Button v-if="remote.olderCursor.value" variant="ghost" :disabled="remote.loadingOlder.value" @click="remote.loadOlder">{{ remote.loadingOlder.value ? '加载中…' : '加载更早' }}</Button>
              <p v-if="remote.generating.value" class="remote-generation" role="status">{{ remote.generationStatus.value || '正在生成…' }}</p>
            </div>
            <div class="remote-timeline-body">
              <p v-if="!remote.messages.value.length" class="remote-empty">还没有消息。在下方输入并发送，继续这个会话。</p>
              <div
                v-for="message in remote.messages.value"
                :key="message.id"
                class="remote-message"
                :class="`remote-message--${message.role}`"
              >
                <template v-if="message.role === 'user'">
                  <div class="remote-bubble">
                    <MessageBody :content="message.content" role="user" />
                    <span v-if="messageTime(message.createdAt)" class="remote-message-time">{{ messageTime(message.createdAt) }}</span>
                  </div>
                </template>
                <template v-else>
                  <span class="remote-message-label">
                    <img :src="zenLogo" alt="" class="remote-message-avatar" aria-hidden="true">
                    <span class="remote-message-name">{{ agentName }}</span>
                    <span v-if="messageTime(message.createdAt)" class="remote-message-time">{{ messageTime(message.createdAt) }}</span>
                  </span>
                  <MessageBody
                    :content="message.content"
                    role="assistant"
                    :streaming="remote.generating.value && message.id === remote.messages.value.at(-1)?.id"
                  />
                  <!-- 委派卡与工具摘要：只有中继下发了 parts 才渲染 -->
                  <RemoteToolParts v-if="message.parts?.length" :parts="message.parts" />
                </template>
              </div>
            </div>
          </div>

          <div class="remote-dock-area">
            <Button variant="bare" v-if="!sticky && unread > 0" type="button" class="remote-jump" @click="jumpToBottom">
              {{ unread }} 条新消息 · 回到底部
            </Button>

            <section v-if="remote.currentAsk.value" class="remote-ask" aria-label="Agent 提问">
              <p class="remote-ask-question">{{ remote.currentAsk.value.question }}</p>
              <!-- 只读：能看审批内容，但不给回答入口。 -->
              <template v-if="remote.readOnly.value">
                <div v-if="remote.currentAsk.value.options.length" class="remote-ask-options">
                  <Tag variant="outline"
                    v-for="option in remote.currentAsk.value.options"
                    :key="option"
                    class="max-w-full border-[var(--color-line)] text-[var(--color-mut)]"
                  >{{ option }}</Tag>
                </div>
                <p class="m-0 text-[11px] text-[var(--color-mut)]">{{ remoteCopy.app.readOnlyAsk }}</p>
              </template>
              <template v-else>
                <div v-if="remote.currentAsk.value.options.length" class="remote-ask-options">
                  <Button
                    v-for="option in remote.currentAsk.value.options"
                    :key="option"
                    variant="outline"
                    size="sm"
                    class="remote-ask-option"
                    :aria-pressed="remote.currentAsk.value.multiple ? askSelected.includes(option) : undefined"
                    :class="{ 'is-picked': remote.currentAsk.value.multiple && askSelected.includes(option) }"
                    :disabled="remote.busy.value"
                    @click="answerOption(option)"
                  >{{ option }}</Button>
                  <Button v-if="remote.currentAsk.value.multiple" size="sm" class="remote-ask-submit" :disabled="remote.busy.value || !askSelected.length" @click="submitAsk">提交</Button>
                </div>
                <form v-if="remote.currentAsk.value.allowFreeText" class="remote-ask-free" @submit.prevent="submitAsk">
                  <Input v-model="askReply" placeholder="输入你的回答…" :disabled="remote.busy.value" enterkeyhint="send" />
                  <Button type="submit" size="sm" :disabled="remote.busy.value || !askReply.trim()">发送</Button>
                </form>
              </template>
            </section>

            <p v-if="remote.readOnly.value" class="remote-composer-wrap m-0 py-3 text-center text-[12px] text-[var(--color-mut)]">{{ remote.accessKnown.value ? remoteCopy.app.readOnlyComposer : remoteCopy.app.accessComposerUnknown }}</p>
            <form v-else class="remote-composer-wrap" @submit.prevent="send">
              <div class="remote-dock remote-glass remote-glass--strong">
                <RemoteComposerTools
                  :skills="remote.catalog.value.skills"
                  :tools="remote.catalog.value.tools"
                  :models="remote.catalog.value.models"
                  :current-model="pickedModel"
                  :disabled="!remote.online.value || remote.busy.value"
                  @insert-skill="insertToken"
                  @insert-tool="insertToken"
                  @set-model="setModelFromTool"
                />
                <div class="remote-composer">
                  <label for="remote-draft" class="sr-only">发送消息</label>
                  <Textarea
                    id="remote-draft"
                    :model-value="draft"
                    variant="ghost"
                    rows="2"
                    placeholder="发送消息…"
                    :disabled="!remote.online.value || remote.busy.value"
                    @update:model-value="updateDraft"
                    @keydown.enter.exact="onEnter"
                  />
                  <Button type="submit" size="icon" class="remote-send" :disabled="!canSend" aria-label="发送消息"><ArrowUp /></Button>
                </div>
              </div>
              <p class="remote-disclaimer">内容由 AI 生成，请注意核实</p>
            </form>
          </div>
        </section>
      </template>
    </main>

    <RemoteTabBar v-if="view === 'sessions'" :items="tabs" :active="tab" @select="(id: string) => (tab = id as typeof tab)" />
  </div>
</template>

<style scoped>
.remote-shell { display: flex; flex-direction: column; width: 100%; min-height: 100%; height: 100dvh; background: var(--color-bg); color: var(--color-txt); }
/* 会话头：返回 + 单行标题 + 副标题，底部一条发丝线 */
.remote-header { position: relative; z-index: var(--z-overlay); flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 56px; padding: max(6px, env(safe-area-inset-top)) 8px 6px 6px; border-bottom: 1px solid var(--color-line-soft); }
.remote-heading { flex: 1; display: flex; align-items: center; gap: 2px; min-width: 0; }
.remote-head-actions { display: flex; align-items: center; gap: 2px; flex: none; }
.remote-head-context { flex: none; padding: 0 6px; border: 1px solid var(--color-line-soft); border-radius: 999px; color: var(--color-mut); font-size: 11px; line-height: 18px; white-space: nowrap; }
.remote-head-status { display: inline-flex; align-items: center; gap: 5px; padding: 0 4px; color: var(--color-mut); font-size: 11px; white-space: nowrap; }
.remote-head-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--color-ok); }
@media (max-width: 420px) {
  .remote-header:has(.remote-head-context) { flex-wrap: wrap; row-gap: 0; }
  .remote-header:has(.remote-head-context) .remote-heading { flex-basis: 100%; }
  .remote-header:has(.remote-head-context) .remote-head-actions { width: 100%; justify-content: flex-end; }
  .remote-head-context { margin-inline-end: auto; margin-inline-start: 8px; }
}
.remote-head-status.is-offline { color: var(--color-danger-fg); }
.remote-head-status.is-offline .remote-head-dot { background: var(--color-danger-fg); }
.remote-title-group { min-width: 0; }
.remote-title-group h1 { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-txt-strong); font-size: 15px; font-weight: 600; line-height: 1.35; }
.remote-head-sub { margin: 1px 0 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-mut); font-size: 12px; line-height: 1.3; }
.remote-update { display: flex; flex: none; align-items: center; gap: 8px; padding: 9px 18px; border-bottom: 1px solid var(--color-line-soft); background: var(--color-side-sel); font-size: 12px; }
.remote-update-text { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; color: var(--color-mut); }
.remote-update-text strong { color: var(--color-txt-strong); font-size: 13px; font-weight: 600; }
.remote-main { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.remote-error { overflow-wrap: anywhere; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 18px; background: var(--color-danger-bg); color: var(--color-danger-fg); font-size: 13px; }
.remote-center { display: flex; flex: 1; flex-direction: column; justify-content: center; align-items: center; padding: 28px; text-align: center; }
.remote-pair { justify-content: flex-start; overflow-y: auto; padding-top: clamp(28px, 11vh, 100px); padding-bottom: max(28px, env(safe-area-inset-bottom)); }
.remote-mark { flex: none; display: grid; place-items: center; width: 52px; height: 52px; margin-bottom: 28px; border: 1px solid var(--color-line-strong); border-radius: var(--radius-shell); font-size: 27px; font-weight: 700; letter-spacing: -.08em; color: var(--color-txt-strong); }
.remote-pair h2 { margin: 0; font-size: var(--font-size-2xl); font-weight: 600; line-height: 1.4; color: var(--color-txt-strong); }
.remote-pair p { margin: 9px 0 32px; max-width: 340px; text-wrap: balance; color: var(--color-mut); font-size: var(--font-size-md); }
.remote-pair-form { display: flex; flex-direction: column; gap: 12px; width: min(100%, 340px); text-align: left; }
#remote-code-error { grid-column: 1 / -1; color: var(--color-danger-fg); font-size: var(--font-size-sm); }
.remote-pair-form label { font-size: 12px; font-weight: 600; color: var(--color-mut); }
.remote-pair-form :deep([data-slot="input"]) { height: 44px; font-size: var(--font-size-lg); }
.remote-pair-form :deep(#remote-code) { font-family: var(--font-mono); letter-spacing: .08em; }
@media (max-height: 610px) {
  .remote-pair { padding: 20px 18px max(16px, env(safe-area-inset-bottom)); }
  .remote-mark { display: none; }
  .remote-pair p { margin-bottom: 18px; }
  .remote-pair-form { gap: 8px; }
}
@media (max-height: 400px) {
  .remote-pair { padding-top: 12px; }
  .remote-pair h2 { font-size: var(--font-size-lg); }
  .remote-pair p { margin: 4px 0 10px; }
}
.remote-pair-form :deep([data-slot="button"]) { min-height: 44px; margin-top: 8px; }
@media (min-width: 540px) and (max-height: 400px) {
  .remote-pair-form { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: center; width: min(100%, 480px); }
  .remote-pair-form :deep([data-slot="button"]) { grid-column: 1 / -1; margin-top: 0; }
}

/* 会话列表：顶部语境区 + 卡片列表 */
.remote-sessions { overflow: auto; width: 100%; max-width: 720px; margin: 0 auto; padding: 16px 16px calc(112px + env(safe-area-inset-bottom)); }
.remote-context { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 16px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-context-copy { min-width: 0; }
.remote-context-eyebrow { margin: 0 0 4px; color: var(--color-mut); font-size: 11px; font-weight: 600; letter-spacing: .08em; }
.remote-context-title { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-txt-strong); font-size: 20px; font-weight: 650; letter-spacing: -.02em; }
.remote-context-meta { margin: 6px 0 0; color: var(--color-mut); font-size: 12px; }
.remote-new-session { flex: none; min-height: 48px; }
.remote-workspace-filter { margin-top: 12px; }
.remote-workspace-filter :deep([data-slot="select-trigger"]) { width: 100%; min-height: 48px; }
.remote-session-list { display: flex; flex-direction: column; gap: 10px; margin: 12px 0 0; padding: 0; list-style: none; }
.remote-session { width: 100%; height: auto; min-height: 72px; justify-content: space-between; gap: 10px; padding: 12px 14px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); text-align: left; white-space: normal; }
.remote-session:hover { border-color: var(--color-line-strong); background: var(--color-side-hover); }
.remote-session:active { background: var(--color-menu-active); }
.remote-session-copy { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.remote-session-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-txt-strong); font-size: 14px; font-weight: 600; }
.remote-session-meta { overflow-wrap: anywhere; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; color: var(--color-mut); font-size: 12px; font-weight: 400; }
.remote-session-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--color-dim); }
.remote-session-dot.is-idle { background: var(--color-ok); }
.remote-session-dot.is-busy { background: var(--color-accent); }
.remote-session-time { font-family: var(--font-mono); }
.remote-session-chevron { flex: none; width: 18px; height: 18px; color: var(--color-dim); }
.remote-empty { margin: 16px 0; padding: 40px 18px; border: 1px dashed var(--color-line); border-radius: var(--radius-lg); color: var(--color-mut); text-align: center; font-size: 13px; }

/* 任务页：容器只负责撑满，列表与详情由 RemoteTasks 自己滚动 */
.remote-tasks-page { display: flex; flex: 1; min-height: 0; }

/* 会话归档：确认条占一行，失败时保持页面不动 */
.remote-archive { display: flex; flex: none; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 16px; border-bottom: 1px solid var(--color-line-soft); background: var(--color-side-sel); }
.remote-archive-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.remote-archive-title { margin: 0; color: var(--color-txt-strong); font-size: 13px; font-weight: 600; }
.remote-archive-name { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-txt-strong); font-size: 13px; }
.remote-archive-body { margin: 0; color: var(--color-mut); font-size: 12px; }
.remote-archive-actions { display: flex; flex: none; gap: 8px; }
.remote-archive-actions :deep([data-slot="button"]) { min-height: 44px; }
/* 新建会话：先选工作区再确认，取消不发请求 */
.remote-new-session-dialog { max-height: 72dvh; overflow-y: auto; overscroll-behavior: contain; display: flex; flex: none; flex-direction: column; gap: 8px; padding: 12px 16px; border-bottom: 1px solid var(--color-line-soft); background: var(--color-side-sel); }
.remote-new-session-title { margin: 0; color: var(--color-txt-strong); font-size: 14px; font-weight: 600; }
.remote-new-session-hint { margin: 0; color: var(--color-txt-strong); font-size: 13px; }
.remote-new-session-note { margin: 0; color: var(--color-mut); font-size: 12px; }
.remote-new-session-warn { margin: 0; color: var(--color-danger-fg); font-size: 12px; }
.remote-new-session-list { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; padding: 0; list-style: none; }
.remote-new-session-list > li { min-width: 0; max-width: 100%; }
.remote-new-session-option { min-height: 44px; max-width: 100%; height: auto; white-space: normal; overflow-wrap: anywhere; }
.remote-new-session-option.is-picked { border-color: var(--color-accent); color: var(--color-accent); }
.remote-new-session-actions { display: flex; gap: 8px; }
.remote-new-session-actions :deep([data-slot="button"]) { min-height: 44px; }

/* 对话：单层滚动 + 底部统一操作坞 */
.remote-conversation { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.remote-timeline { display: flex; flex: 1; flex-direction: column; gap: 8px; overflow-y: auto; min-height: 0; width: 100%; padding: 12px max(12px, calc((100% - 720px) / 2)) 16px; overscroll-behavior: contain; }
.remote-timeline-top { display: flex; flex-direction: column; align-items: center; gap: 8px; }
.remote-timeline-body { display: flex; flex-direction: column; gap: 12px; width: 100%; }
.remote-generation { margin: 0; color: var(--color-mut); font-size: 12px; }
.remote-message { align-self: flex-start; max-width: 100%; min-width: 0; }
.remote-message-label { display: flex; align-items: center; gap: 5px; margin-bottom: 4px; color: var(--color-mut); font-size: 12px; font-weight: 500; }
.remote-message-avatar { flex: none; width: 16px; height: 16px; border-radius: 999px; object-fit: cover; }
.remote-message-name { color: var(--color-txt-strong); font-weight: 600; }
.remote-message-time { color: var(--color-dim); font-weight: 400; font-family: var(--font-mono); }
/* 手机侧栏：用户消息右对齐浅底气泡，Agent 正文左对齐无壳 */
.remote-message--user { align-self: flex-end; max-width: min(80%, 520px); }
.remote-bubble { display: flex; flex-direction: column; gap: 2px; padding: 8px 12px; border-radius: var(--radius-lg); background: var(--color-side-sel); }
.remote-bubble :deep(.message-body__text) { font-size: 14px; line-height: 1.6; }
.remote-bubble .remote-message-time { align-self: flex-end; color: var(--color-mut); font-size: 10px; }
.remote-ask { display: flex; flex: none; flex-direction: column; gap: 10px; margin: 0 max(12px, calc((100% - 720px) / 2)) 8px; padding: 12px 14px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-ask-question { margin: 0; color: var(--color-txt-strong); font-size: 14px; line-height: 1.6; }
.remote-ask-options { display: flex; flex-wrap: wrap; gap: 8px; }
.remote-ask-option { height: auto; min-height: 48px; max-width: 100%; gap: 6px; padding: 8px 14px; border-radius: 999px; text-align: left; white-space: normal; }
.remote-ask-option.is-picked { border-color: var(--color-accent); background: var(--color-menu-active); color: var(--color-accent); }
.remote-ask-submit { min-height: 48px; }
.remote-ask-free { display: flex; gap: 8px; }
.remote-ask-free :deep([data-slot="input"]) { min-height: 48px; }
.remote-ask-free :deep([data-slot="button"]) { min-height: 48px; }
.remote-dock-area { position: relative; flex: none; padding-top: 8px; }
/* 底部安全区：键盘弹出时输入坞仍贴着可视区底边（100dvh + safe-area） */
.remote-composer-wrap { width: 100%; padding: 0 max(12px, calc((100% - 720px) / 2)) max(6px, env(safe-area-inset-bottom)); }
.remote-jump { position: absolute; left: 50%; bottom: calc(100% + 8px); transform: translateX(-50%); min-height: 44px; padding: 0 16px; border: 1px solid var(--color-line); border-radius: 999px; background: var(--color-composer-surface); color: var(--color-txt-strong); font-size: 12px; white-space: nowrap; box-shadow: var(--shadow-composer); }
.remote-dock { display: flex; flex-direction: column; gap: 6px; padding: 8px; border-radius: var(--radius-shell); }
.remote-composer { display: flex; align-items: flex-end; gap: 6px; padding-left: 4px; }
.remote-composer :deep(textarea) { min-height: 44px; max-height: 140px; resize: none; padding: 10px 0; font-size: 16px; line-height: 1.45; color: var(--color-txt-strong); }
.remote-send { flex: none; width: 44px; height: 44px; border-radius: 999px; background: var(--color-accent); color: var(--color-accent-fg); }
.remote-send:hover { background: var(--color-accent); }
.remote-send:disabled { background: var(--color-sunken); color: var(--color-dim); }
.remote-disclaimer { margin: 8px 0 0; color: var(--color-dim); font-size: 11px; text-align: center; }

/* 设置：四组卡片 */
.remote-settings { display: flex; flex-direction: column; gap: 12px; overflow: auto; width: 100%; max-width: 720px; margin: 0 auto; padding: 20px 16px calc(112px + env(safe-area-inset-bottom)); }
.remote-card { display: flex; flex-direction: column; gap: 8px; padding: 14px 16px 16px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-card-head { display: flex; align-items: center; gap: 8px; }
.remote-card-icon { display: flex; color: var(--color-mut); }
.remote-card-icon :deep(svg) { width: 18px; height: 18px; }
.remote-card h2 { margin: 0; color: var(--color-txt-strong); font-size: 14px; font-weight: 600; }
.remote-card-value { margin: 0; color: var(--color-txt-strong); font-size: 15px; font-weight: 600; }
.remote-meta { margin: 0; color: var(--color-mut); font-size: 12px; line-height: 1.5; }
.remote-mono { font-family: var(--font-mono); font-size: 11px; overflow-wrap: anywhere; }
.remote-card-action { align-self: flex-start; min-height: 48px; }
.remote-card--danger { border-color: var(--color-danger-fg); }
.remote-card--danger .remote-card-icon { color: var(--color-danger-fg); }
.remote-card--danger .remote-switch { align-self: flex-start; min-height: 48px; border-color: var(--color-danger-fg); color: var(--color-danger-fg); }
.remote-card--danger .remote-switch:hover { background: var(--color-danger-bg); color: var(--color-danger-fg); }
</style>
