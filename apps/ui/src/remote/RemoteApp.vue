<script setup lang="ts">
import { IconArrowLeft as ArrowLeft, IconArrowUp as ArrowUp, IconChevronRight as ChevronRight, IconRefresh as RefreshCw, IconWifiOff as WifiOff } from "@tabler/icons-vue";
import { computed, nextTick, onMounted, shallowRef, useTemplateRef, watch } from "vue";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { pairingStore } from "./pairingStore";
import { appUpdate, checkAppUpdate, installAppUpdate, postponeUpdate } from "./appUpdate";
import { relayOrigin, useRemote } from "./useRemote";

const remote = useRemote(pairingStore);
const relay = shallowRef(import.meta.env.VITE_ZEN_RELAY_URL?.trim() || "");
const showRelay = shallowRef(!relay.value);
const code = shallowRef("");
const draft = shallowRef("");
const updateOrigin = computed(() => {
  if (remote.pairingOrigin.value) return remote.pairingOrigin.value;
  try {
    return relay.value ? relayOrigin(relay.value) : null;
  } catch {
    return null;
  }
});

onMounted(() => void checkAppUpdate(updateOrigin.value));
watch(updateOrigin, (origin) => void checkAppUpdate(origin));

async function pair() {
  if (await remote.pair(relay.value, code.value)) code.value = "";
}

async function disconnect() {
  await remote.disconnect();
  if (!remote.paired.value) draft.value = "";
}
const timeline = useTemplateRef<HTMLElement>("timeline");
const view = computed(() => !remote.paired.value ? "pair" : remote.selectedId.value ? "conversation" : "sessions");
const statusLabel = computed(() => !remote.online.value ? "设备离线" : !remote.connected.value ? "正在同步" : "已连接");
const canSend = computed(() => remote.online.value && !remote.busy.value && Boolean(draft.value.trim()));

async function send() {
  const text = draft.value.trim();
  if (!text || !canSend.value) return;
  if (await remote.send(text)) draft.value = "";
}

function onEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void send();
}

watch(() => remote.messages.value, async () => {
  await nextTick();
  timeline.value?.scrollTo({ top: timeline.value.scrollHeight, behavior: "smooth" });
});
</script>

<template>
  <div class="remote-shell">
    <header class="remote-header">
      <div class="remote-heading">
        <Button v-if="view === 'conversation'" variant="ghost" size="icon-lg" aria-label="返回会话列表" @click="remote.leaveSession">
          <ArrowLeft />
        </Button>
        <div class="remote-title-group">
          <span class="remote-brand">Zen <span class="remote-brand-divider">/</span> 远程</span>
          <h1>{{ view === 'conversation' ? remote.selected.value?.title || '会话' : view === 'pair' ? '连接设备' : remote.deviceName.value || '会话' }}</h1>
        </div>
      </div>
      <Button v-if="view !== 'pair'" variant="ghost" size="icon-lg" aria-label="刷新连接" :disabled="remote.loading.value" @click="remote.start">
        <RefreshCw />
      </Button>
    </header>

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
        <div class="remote-mark" aria-hidden="true">Z</div>
        <h2>在手机上继续对话</h2>
        <p>在桌面 Zen 的「设置 → 远程」生成配对码。</p>
        <form class="remote-pair-form" @submit.prevent="pair">
          <label for="remote-code">一次性配对码</label>
          <Input id="remote-code" v-model="code" type="text" inputmode="numeric" autocomplete="one-time-code" enterkeyhint="go" maxlength="8" placeholder="8 位数字" :disabled="remote.busy.value" />
          <template v-if="showRelay">
            <label for="remote-relay">中继地址（与桌面端相同）</label>
            <Input id="remote-relay" v-model="relay" inputmode="url" autocapitalize="none" autocomplete="url" spellcheck="false" :disabled="remote.busy.value" />
          </template>
          <Button v-else variant="ghost" type="button" @click="showRelay = true">更换中继地址</Button>
          <Button size="lg" type="submit" :disabled="remote.busy.value || !relay.trim() || !/^\d{8}$/.test(code.trim())">{{ remote.busy.value ? '正在配对…' : '连接设备' }}</Button>
        </form>
      </section>

      <template v-else>
        <div class="remote-status" :class="{ 'remote-status--offline': !remote.online.value }" role="status" aria-live="polite">
          <WifiOff v-if="!remote.online.value" aria-hidden="true" />
          <span v-else class="remote-status-dot" aria-hidden="true"></span>
          <span>{{ statusLabel }}</span>
          <span v-if="!remote.online.value" class="remote-status-hint">请确认桌面端已打开，连接恢复后可继续。</span>
        </div>

        <section v-if="view === 'sessions'" class="remote-sessions" aria-label="会话列表">
          <div class="remote-section-heading">
            <h2>工作区会话</h2>
            <span>{{ remote.visibleSessions.value.length }}</span>
          </div>
          <div class="remote-session-actions">
            <Select v-model="remote.workspaceId.value">
              <SelectTrigger aria-label="选择工作区"><SelectValue placeholder="公共区" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="common">公共区</SelectItem>
                <SelectItem v-for="workspace in remote.workspaces.value.filter((item) => item.id !== 'common')" :key="workspace.id" :value="workspace.id">{{ workspace.name }}</SelectItem>
              </SelectContent>
            </Select>
            <Button :disabled="!remote.online.value || remote.busy.value" @click="remote.createSession">新建会话</Button>
          </div>
          <Button variant="ghost" class="remote-switch" :disabled="remote.busy.value || remote.loading.value" @click="disconnect">解除配对</Button>
          <p v-if="!remote.visibleSessions.value.length" class="remote-empty">{{ remote.online.value ? '这个工作区还没有会话。' : '设备离线，恢复连接后会自动加载会话。' }}</p>
          <ul v-else class="remote-session-list">
            <li v-for="session in remote.visibleSessions.value" :key="session.id">
              <Button variant="ghost" class="remote-session" @click="remote.selectSession(session.id)">
                <span class="remote-session-copy">
                  <span class="remote-session-title">{{ session.title || '未命名会话' }}</span>
                  <span class="remote-session-meta">{{ session.state || '会话' }}<template v-if="session.updatedAt"> · {{ new Date(session.updatedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }}</template></span>
                </span>
                <ChevronRight aria-hidden="true" />
              </Button>
            </li>
          </ul>
        </section>

        <section v-else class="remote-conversation" aria-label="对话">
          <div ref="timeline" class="remote-timeline" data-select-text>
            <Button v-if="remote.olderCursor.value" variant="ghost" :disabled="remote.loadingOlder.value" @click="remote.loadOlder">{{ remote.loadingOlder.value ? '加载中…' : '加载更早' }}</Button>
            <p v-if="remote.generating.value" class="remote-generation" role="status">{{ remote.generationStatus.value || '正在生成…' }}</p>
            <p v-if="!remote.messages.value.length" class="remote-empty">还没有消息。在下方输入并发送，继续这个会话。</p>
            <div v-for="message in remote.messages.value" :key="message.id" class="remote-message" :class="{ 'remote-message--user': message.role === 'user' }">
              <span class="remote-message-label">{{ message.role === 'user' ? '你' : 'Zen' }}</span>
              <p>{{ message.content }}</p>
            </div>
          </div>
          <form class="remote-composer-wrap" @submit.prevent="send">
            <div class="remote-composer">
              <label for="remote-draft" class="sr-only">发送消息</label>
              <Textarea id="remote-draft" v-model="draft" variant="ghost" rows="2" placeholder="发送消息…" :disabled="!remote.online.value || remote.busy.value" @keydown.enter.exact="onEnter" />
              <Button type="submit" size="icon" class="remote-send" :disabled="!canSend" aria-label="发送消息"><ArrowUp /></Button>
            </div>
            <p class="remote-disclaimer">内容由 AI 生成，请注意核实</p>
          </form>
        </section>
      </template>
    </main>
  </div>
</template>

<style scoped>
.remote-shell { display: flex; flex-direction: column; width: 100%; min-height: 100%; height: 100dvh; background: var(--color-bg); color: var(--color-txt); }
.remote-header { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 76px; padding: max(14px, env(safe-area-inset-top)) 18px 12px; border-bottom: 1px solid var(--color-line-soft); }
.remote-heading { display: flex; align-items: center; gap: 8px; min-width: 0; }
.remote-title-group { min-width: 0; }
.remote-brand { font-size: 11px; font-weight: 600; letter-spacing: .03em; color: var(--color-mut); }
.remote-brand-divider { padding: 0 3px; color: var(--color-dim); }
.remote-title-group h1 { margin: 2px 0 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 18px; font-weight: 650; letter-spacing: -.02em; color: var(--color-txt-strong); }
.remote-update { display: flex; flex: none; align-items: center; gap: 8px; padding: 9px 18px; border-bottom: 1px solid var(--color-line-soft); background: var(--color-side-sel); font-size: 12px; }
.remote-update-text { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; color: var(--color-mut); }
.remote-update-text strong { color: var(--color-txt-strong); font-size: 13px; font-weight: 600; }
.remote-main { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.remote-error { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 18px; background: var(--color-danger-bg); color: var(--color-danger-fg); font-size: 13px; }
.remote-center { display: flex; flex: 1; flex-direction: column; justify-content: center; align-items: center; padding: 28px; text-align: center; }
.remote-pair { justify-content: flex-start; overflow-y: auto; padding-top: clamp(28px, 11vh, 100px); padding-bottom: max(28px, env(safe-area-inset-bottom)); }
.remote-mark { display: grid; place-items: center; width: 52px; height: 52px; margin-bottom: 28px; border: 1px solid var(--color-line-strong); border-radius: var(--radius-shell); font-size: 27px; font-weight: 700; letter-spacing: -.08em; color: var(--color-txt-strong); }
.remote-pair h2 { margin: 0; font-size: 24px; font-weight: 650; letter-spacing: -.025em; color: var(--color-txt-strong); }
.remote-pair p { margin: 9px 0 32px; color: var(--color-mut); font-size: 14px; }
.remote-pair-form { display: flex; flex-direction: column; gap: 12px; width: min(100%, 340px); text-align: left; }
.remote-pair-form label { font-size: 12px; font-weight: 600; color: var(--color-mut); }
.remote-pair-form :deep([data-slot="input"]) { height: 44px; font-family: var(--font-mono); font-size: 17px; letter-spacing: .08em; }
.remote-pair-form :deep([data-slot="button"]) { min-height: 44px; margin-top: 8px; }
.remote-session-actions { display: flex; gap: 8px; margin-bottom: 8px; }
.remote-session-actions :deep([data-slot="select-trigger"]) { flex: 1; min-width: 0; }
.remote-switch { margin-bottom: 12px; }
.remote-generation { margin: 0; color: var(--color-mut); font-size: 12px; }
.remote-status { display: flex; align-items: center; gap: 8px; flex: none; min-height: 38px; padding: 7px 20px; border-bottom: 1px solid var(--color-line-soft); color: var(--color-mut); font-size: 12px; }
.remote-status svg { width: 14px; height: 14px; }
.remote-status-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--color-ok); }
.remote-status--offline { flex-wrap: wrap; background: var(--color-danger-bg); color: var(--color-danger-fg); }
.remote-status-hint { margin-left: auto; }
.remote-sessions { overflow: auto; width: 100%; max-width: 720px; margin: 0 auto; padding: 27px 18px 40px; }
.remote-section-heading { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 15px; color: var(--color-dim); font-size: 12px; }
.remote-section-heading h2 { margin: 0; color: var(--color-txt-strong); font-size: 14px; font-weight: 600; }
.remote-session-list { margin: 0; padding: 0; list-style: none; }
.remote-session-list li + li { border-top: 1px solid var(--color-line-soft); }
.remote-session { width: 100%; height: auto; min-height: 72px; padding: 11px 4px; justify-content: space-between; text-align: left; }
.remote-session-copy { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.remote-session-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-txt-strong); font-size: 14px; font-weight: 550; }
.remote-session-meta { color: var(--color-mut); font-size: 12px; font-weight: 400; }
.remote-session :deep(svg) { color: var(--color-dim); }
.remote-empty { margin: auto; padding: 40px 18px; color: var(--color-mut); text-align: center; font-size: 13px; }
.remote-conversation { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.remote-timeline { display: flex; flex: 1; flex-direction: column; gap: 25px; overflow-y: auto; min-height: 0; width: 100%; padding: 28px max(20px, calc((100% - 690px) / 2)) 30px; overscroll-behavior: contain; }
.remote-message { align-self: flex-start; max-width: 100%; min-width: 0; }
.remote-message-label { display: block; margin-bottom: 7px; font-size: 11px; font-weight: 600; color: var(--color-mut); }
.remote-message p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--color-txt-strong); font-size: 14px; line-height: 1.75; user-select: text; }
.remote-message--user { align-self: flex-end; max-width: min(86%, 540px); padding: 10px 14px; border-radius: var(--radius-lg); background: var(--color-side-sel); }
.remote-message--user .remote-message-label { margin-bottom: 3px; }
.remote-composer-wrap { flex: none; width: 100%; padding: 12px max(16px, calc((100% - 690px) / 2)) max(10px, env(safe-area-inset-bottom)); background: var(--color-bg); box-shadow: var(--shadow-edge-top); }
.remote-composer { display: flex; align-items: flex-end; gap: 8px; padding: 8px 9px 8px 13px; border-radius: var(--radius-shell); background: var(--color-composer-surface); box-shadow: var(--shadow-composer); }
.remote-composer :deep(textarea) { min-height: 46px; max-height: 160px; resize: none; padding: 5px 0; font-size: 16px; line-height: 1.5; color: var(--color-txt-strong); }
.remote-send { flex: none; margin-bottom: 2px; border-radius: var(--radius); background: var(--color-accent); color: var(--color-accent-fg); }
.remote-send:hover { background: var(--color-accent); }
.remote-send:disabled { background: var(--color-sunken); color: var(--color-dim); }
.remote-disclaimer { margin: 10px 0 0; color: var(--color-dim); font-size: 11px; text-align: center; }
@media (max-width: 420px) { .remote-status-hint { flex-basis: 100%; margin-left: 22px; } }
@media (prefers-reduced-motion: reduce) { .remote-shell * { scroll-behavior: auto !important; } }
</style>
