<script setup lang="ts">
import { IconCheck as Check, IconCloudDownload as CloudDownload, IconCloudUpload as CloudUpload, IconExternalLink as ExternalLink } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import zenAvatar from "@/assets/agent-logos/zen.png";
import FeishuLogo from "@/components/brand/FeishuLogo.vue";
import GithubMark from "@/components/brand/GithubMark.vue";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import type { VelaApi } from "@/types/zen-api";
import { useAgentStore } from "@/stores/agent";
import { useSettingsStore } from "@/stores/settings";
import { useUserStore } from "@/stores/user";

const { t } = useI18n();
const userStore = useUserStore();
const settingsStore = useSettingsStore();
const agentStore = useAgentStore();
const { auth, loading, refreshing, deviceCode, loginError, codeCopied } = storeToRefs(userStore);
const { settings: agentSettings, syncBusy, lastSync, larkStatus } = storeToRefs(agentStore);

const user = computed(() => auth.value.user);

/** 登录方式选择面板是否展开（点击「登录」后先选 GitHub / 飞书） */
const loginChoiceOpen = ref(false);
/** 飞书登录流程阶段（事件由主进程 lark:login-event 推送） */
type LarkLoginPhase = "idle" | "starting" | "waiting" | "done" | "cancelled" | "error";
const larkPhase = ref<LarkLoginPhase>("idle");
const larkUrl = ref<string | null>(null);
const larkError = ref<string | null>(null);
const larkActive = computed(() => larkPhase.value !== "idle");

/** 已连接的飞书身份（复用飞书桥接的 auth 快照；可与 GitHub 登录并存） */
const larkIdentity = computed(() => {
  const snapshot = larkStatus.value?.auth;
  if (!snapshot?.available || !snapshot.userOpenId) {
    return null;
  }
  return snapshot.userName || snapshot.userOpenId;
});

/** 左下角展示身份偏好（auto = GitHub 优先） */
const displayPref = computed(() => settingsStore.settings.displayAccount ?? "auto");

type ImportSections = NonNullable<Awaited<ReturnType<VelaApi["sync"]["previewImport"]>>["preview"]>;
const filePassword = ref("");
const fileBusy = ref(false);
const fileError = ref("");
const fileNotice = ref("");
const importSections = ref<ImportSections["sections"] | null>(null);
const selectedSections = ref<string[]>([]);
const importConfirmOpen = ref(false);

function clearImportPreview() {
  importSections.value = null;
  selectedSections.value = [];
  importConfirmOpen.value = false;
}

async function exportLocalFile() {
  if (!filePassword.value || fileBusy.value) return;
  fileBusy.value = true;
  fileError.value = "";
  fileNotice.value = "";
  try {
    const result = await window.vela?.sync?.exportFile(filePassword.value);
    if (!result) fileError.value = t("settings.profile.fileUnavailable");
    else if (result.ok) fileNotice.value = t("settings.profile.exportDone");
    else if (!result.canceled) fileError.value = result.error || t("settings.profile.exportFailed");
  } catch (error) {
    fileError.value = error instanceof Error ? error.message : t("settings.profile.exportFailed");
  } finally {
    filePassword.value = "";
    fileBusy.value = false;
  }
}

async function previewLocalFile() {
  if (!filePassword.value || fileBusy.value) return;
  clearImportPreview();
  fileBusy.value = true;
  fileError.value = "";
  fileNotice.value = "";
  try {
    const result = await window.vela?.sync?.previewImport(filePassword.value);
    if (!result) fileError.value = t("settings.profile.fileUnavailable");
    else if (result.ok && result.preview) {
      importSections.value = result.preview.sections;
    } else if (!result.canceled) {
      fileError.value = result.error || t("settings.profile.previewFailed");
    }
  } catch (error) {
    fileError.value = error instanceof Error ? error.message : t("settings.profile.previewFailed");
  } finally {
    filePassword.value = "";
    fileBusy.value = false;
  }
}

function toggleImportSection(id: string, checked: boolean | "indeterminate") {
  selectedSections.value = checked === true
    ? [...selectedSections.value, id]
    : selectedSections.value.filter((selected) => selected !== id);
}

async function applyLocalFile() {
  if (fileBusy.value || !importSections.value || !selectedSections.value.length) return;
  fileBusy.value = true;
  fileError.value = "";
  fileNotice.value = "";
  try {
    // 跨 contextBridge 仅传普通字符串数组，不传 Vue 响应式 Proxy。
    const result = await window.vela?.sync?.applyImport([...selectedSections.value]);
    if (!result) fileError.value = t("settings.profile.fileUnavailable");
    else if (result.ok) {
      clearImportPreview();
      fileNotice.value = t("settings.profile.importDone");
    } else fileError.value = result.error || t("settings.profile.importFailed");
  } catch (error) {
    fileError.value = error instanceof Error ? error.message : t("settings.profile.importFailed");
  } finally {
    fileBusy.value = false;
  }
}

let disposeLarkLogin: (() => void) | null = null;
onMounted(() => {
  disposeLarkLogin =
    window.vela?.lark?.onLoginEvent((event) => {
      if (event.status === "url") {
        larkPhase.value = "waiting";
        larkUrl.value = event.url;
        // 授权页走系统浏览器，避免在内置浏览器打开与设置弹窗冲突；按钮仅作手动兜底
        void window.vela?.app.openSystemExternal(event.url);
      } else if (event.status === "done") {
        larkPhase.value = "done";
        larkUrl.value = null;
        void agentStore.refreshLark();
      } else if (event.status === "cancelled") {
        larkPhase.value = "cancelled";
        larkUrl.value = null;
      } else {
        larkPhase.value = "error";
        larkError.value = event.message;
        larkUrl.value = null;
      }
    }) ?? null;
});
onUnmounted(() => {
  disposeLarkLogin?.();
  disposeLarkLogin = null;
});

/** 登录有效期：自登录起 3 个月 */
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const expiryLabel = computed(() => {
  const loginAt = auth.value.loginAt;
  if (!loginAt) {
    return null;
  }
  const until = new Date(loginAt + SESSION_TTL_MS);
  return t("settings.profile.expiry", {
    date: `${until.getFullYear()}/${until.getMonth() + 1}/${until.getDate()}`,
  });
});

const stats = computed(() => {
  const u = user.value;
  if (!u) {
    return [];
  }
  return [
    { label: t("settings.profile.statsRepos"), value: u.publicRepos ?? 0 },
    { label: t("settings.profile.statsFollowers"), value: u.followers ?? 0 },
    { label: t("settings.profile.statsFollowing"), value: u.following ?? 0 },
  ];
});

const metaLines = computed(() => {
  const u = user.value;
  if (!u) {
    return [] as string[];
  }
  const lines: string[] = [];
  if (u.company) {
    lines.push(u.company);
  }
  if (u.location) {
    lines.push(u.location);
  }
  if (u.email) {
    lines.push(u.email);
  }
  return lines;
});

const blogLabel = computed(() => {
  const blog = user.value?.blog;
  return blog ? blog.replace(/^https?:\/\//, "") : "";
});

watch(
  () => settingsStore.settingsOpen,
  (open) => {
    if (open) {
      void userStore.refreshProfile();
      // 打开设置即刷新飞书身份快照（登录后展示「飞书：xxx」）
      void agentStore.refreshLark();
    }
  },
);

function onOpenProfile() {
  if (user.value?.htmlUrl) {
    void userStore.openExternal(user.value.htmlUrl);
  }
}

function onOpenBlog() {
  if (!user.value?.blog) {
    return;
  }
  const url = user.value.blog.startsWith("http")
    ? user.value.blog
    : `https://${user.value.blog}`;
  void userStore.openExternal(url);
}

/** 选择 GitHub：收起选择面板，走既有 device flow */
function chooseGithub() {
  loginChoiceOpen.value = false;
  larkPhase.value = "idle";
  larkError.value = null;
  void userStore.login();
}

/** 选择飞书：主进程发起 lark-cli device flow，结果经 lark:login-event 推送 */
async function chooseLark() {
  loginChoiceOpen.value = false;
  larkError.value = null;
  larkUrl.value = null;
  larkPhase.value = "starting";
  try {
    await window.vela?.lark?.login();
  } catch (error) {
    larkPhase.value = "error";
    larkError.value = error instanceof Error ? error.message : t("settings.profile.larkLoginFailed");
  }
}

async function cancelLark() {
  await window.vela?.lark?.cancelLogin();
}

function openLarkUrl() {
  if (larkUrl.value) {
    void window.vela?.app.openSystemExternal(larkUrl.value);
  }
}

/** 从飞书流程终态回到初始（可重新发起或改选 GitHub） */
function resetLark() {
  larkPhase.value = "idle";
  larkError.value = null;
  larkUrl.value = null;
}
</script>

<template>
  <section id="set-profile" class="flex flex-col scroll-mt-2">
    <Card v-if="auth.loggedIn && user" size="sm" class="settings-card">
      <CardContent class="flex flex-col gap-4 p-4">
        <div class="flex items-start gap-3.5">
          <Avatar class="size-14 rounded-xl">
            <AvatarImage v-if="user.avatarUrl" :src="user.avatarUrl" :alt="user.login" />
            <AvatarFallback class="text-base">{{ user.login.slice(0, 1).toUpperCase() }}</AvatarFallback>
          </Avatar>
          <div class="flex min-w-0 flex-1 flex-col gap-1">
            <div class="text-[16px] leading-tight font-semibold text-[var(--color-txt-strong)]">
              {{ user.name || user.login }}
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-[13px] text-[var(--color-mut)]">@{{ user.login }}</span>
              <Button variant="ghost" size="xs" class="h-auto gap-1 px-1.5 text-xs" @click="onOpenProfile">
                <ExternalLink data-icon="inline-start" />
                GitHub
              </Button>
            </div>
            <p v-if="user.bio" class="mt-1 text-[12px] leading-normal text-[var(--color-txt)]">
              {{ user.bio }}
            </p>
            <ul
              v-if="metaLines.length"
              class="m-0 mt-1 flex list-none flex-wrap gap-x-3 gap-y-1.5 p-0 text-[12px] text-[var(--color-mut)]"
            >
              <li v-for="line in metaLines" :key="line">{{ line }}</li>
            </ul>
            <Button
              v-if="user.blog"
              variant="ghost"
              size="xs"
              class="h-auto w-fit max-w-full gap-1 px-1.5 text-xs"
              @click="onOpenBlog"
            >
              <span class="truncate">{{ blogLabel }}</span>
              <ExternalLink data-icon="inline-end" />
            </Button>
          </div>
        </div>

        <div class="grid grid-cols-3 gap-2">
          <div
            v-for="item in stats"
            :key="item.label"
            class="rounded-lg border border-[var(--color-line-soft)] bg-[var(--color-np-btn-bg)] px-2 py-2.5 text-center"
          >
            <div class="text-[16px] font-semibold tabular-nums text-[var(--color-txt-strong)]">
              {{ item.value }}
            </div>
            <div class="mt-0.5 text-[11px] text-[var(--color-mut)]">{{ item.label }}</div>
          </div>
        </div>

        <div class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" :disabled="refreshing" @click="userStore.refreshProfile()">
            {{ refreshing ? t("settings.profile.refreshing") : t("settings.profile.refresh") }}
          </Button>
          <Button variant="destructive" size="sm" @click="userStore.logout()">{{ t("settings.profile.logout") }}</Button>
        </div>
        <p v-if="expiryLabel" class="m-0 text-[11px] text-[var(--color-dim)]">
          {{ expiryLabel }}
        </p>

        <!-- 飞书桥接身份（与 GitHub 账号并存展示，互不覆盖） -->
        <div v-if="larkIdentity" class="flex items-center gap-1.5 text-[12px] text-[var(--color-txt)]">
          <FeishuLogo class="size-3.5 flex-none" />
          <span>{{ t("settings.profile.larkConnected", { name: larkIdentity }) }}</span>
        </div>

        <!-- 关联账户：登录其一后可绑定另一个；两账户并存时可选择左下角展示身份 -->
        <div
          v-if="larkIdentity"
          class="flex flex-col gap-2 rounded-xl border border-[var(--color-line-soft)] bg-[var(--color-np-btn-bg)] p-3"
        >
          <div class="text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.profile.linkedAccounts") }}</div>
          <div class="flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              class="h-auto gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-normal transition-colors duration-[var(--motion-fast)] hover:bg-transparent dark:hover:bg-transparent"
              :class="
                displayPref === 'lark'
                  ? 'border-[var(--color-ok)] text-[var(--color-txt-strong)] hover:text-[var(--color-txt-strong)]'
                  : 'border-[var(--color-line-soft)] text-[var(--color-mut)] hover:border-[var(--color-line)] hover:text-[var(--color-mut)]'
              "
              :aria-pressed="displayPref === 'lark'"
              @click="settingsStore.setDisplayAccount('lark')"
            >
              <FeishuLogo class="size-3.5 flex-none" />
              {{ t("settings.profile.displayLark", { name: larkIdentity }) }}
            </Button>
            <Button
              variant="ghost"
              class="h-auto gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-normal transition-colors duration-[var(--motion-fast)] hover:bg-transparent dark:hover:bg-transparent"
              :class="
                displayPref !== 'lark'
                  ? 'border-[var(--color-ok)] text-[var(--color-txt-strong)] hover:text-[var(--color-txt-strong)]'
                  : 'border-[var(--color-line-soft)] text-[var(--color-mut)] hover:border-[var(--color-line)] hover:text-[var(--color-mut)]'
              "
              :aria-pressed="displayPref !== 'lark'"
              @click="settingsStore.setDisplayAccount('github')"
            >
              {{ t("settings.profile.displayGithub", { login: user.login }) }}
            </Button>
          </div>
        </div>

        <!-- 配置云同步 -->
        <div class="flex flex-col gap-2 rounded-xl border border-[var(--color-line-soft)] bg-[var(--color-np-btn-bg)] p-3">
          <div class="flex items-center justify-between gap-2">
            <div class="text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.profile.syncTitle") }}</div>
            <label class="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--color-mut)]">
              <Checkbox
                :model-value="agentSettings.syncEnabled"
                :aria-label="t('settings.profile.syncAllow')"
                @update:model-value="agentStore.updateSettings({ syncEnabled: !agentSettings.syncEnabled })"
              />
              {{ t("settings.profile.syncAllow") }}
            </label>
          </div>
          <p class="m-0 text-[11px] leading-snug text-[var(--color-mut)]">
            {{ t("settings.profile.syncDesc", { repo: agentSettings.syncRepo || "zen-config" }) }}
          </p>
          <div class="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" :disabled="syncBusy || !agentSettings.syncEnabled" @click="agentStore.syncUpload()">
              <CloudUpload :size="13" data-icon="inline-start" />{{ t("settings.profile.syncUpload") }}
            </Button>
            <Button variant="outline" size="sm" :disabled="syncBusy || !agentSettings.syncEnabled" @click="agentStore.syncDownload()">
              <CloudDownload :size="13" data-icon="inline-start" />{{ t("settings.profile.syncDownload") }}
            </Button>
          </div>
          <p
            v-if="lastSync"
            class="m-0 text-[11px]"
            :class="lastSync.ok ? 'text-[var(--color-mut)]' : 'text-[var(--color-danger-fg)]'"
          >
            {{
              lastSync.ok
                ? t("settings.profile.syncedOk", {
                    repo: lastSync.repo ?? "",
                    summary: lastSync.summary
                      ? t("settings.profile.syncedSummary", { summary: lastSync.summary })
                      : "",
                  })
                : lastSync.error
            }}
          </p>
        </div>
      </CardContent>
    </Card>

    <Card v-else size="sm" class="settings-card">
      <CardContent class="flex flex-col items-start gap-3 p-4">
        <div class="flex items-center gap-2.5">
          <Avatar class="size-10 flex-none rounded-xl">
            <AvatarImage :src="zenAvatar" alt="Vela" />
            <AvatarFallback>V</AvatarFallback>
          </Avatar>
          <div>
            <div class="text-[14px] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.profile.zenUser") }}</div>
            <div class="text-[12px] text-[var(--color-mut)]">{{ t("settings.profile.localMode") }}</div>
          </div>
        </div>
        <p class="m-0 text-[12px] leading-normal text-[var(--color-mut)]">
          {{ t("settings.profile.localDesc") }}
        </p>
        <div v-if="deviceCode && loading" class="text-[12px] text-[var(--color-txt)]">
          {{ t("settings.profile.deviceCodeHint") }}
          <Button
            variant="ghost"
            class="h-auto ml-1 inline-flex items-center gap-1 rounded bg-[var(--color-np-btn-bg)] px-1.5 py-0.5 align-middle font-[family-name:var(--font-mono)] text-[13px] font-normal tracking-[0.08em] transition-colors duration-[var(--motion-fast)] hover:text-[var(--color-txt-strong)] hover:bg-[var(--color-np-btn-bg)] dark:hover:bg-[var(--color-np-btn-bg)]"
            :aria-label="codeCopied ? t('settings.profile.copiedCodeAria') : t('settings.profile.copyCodeAria')"
            :title="codeCopied ? t('settings.profile.copiedTitle') : t('settings.profile.copyTitle')"
            @click="userStore.copyUserCode()"
          >
            {{ deviceCode.userCode }}
            <Check v-if="codeCopied" class="size-3 text-[var(--color-ok)]" aria-hidden="true" />
          </Button>
          <span v-if="codeCopied" class="ml-1 text-[11px] text-[var(--color-ok)]">{{ t("settings.profile.copiedHint") }}</span>
        </div>
        <p v-if="loginError" class="m-0 text-[12px] text-[var(--color-danger-fg)]">{{ loginError }}</p>

        <!-- 已连接的飞书身份（与 GitHub 账号并存展示，互不覆盖） -->
        <div v-if="larkIdentity" class="flex items-center gap-1.5 text-[12px] text-[var(--color-txt)]">
          <FeishuLogo class="size-3.5 flex-none" />
          <span>{{ t("settings.profile.larkConnected", { name: larkIdentity }) }}</span>
        </div>

        <!-- 飞书登录流程状态 -->
        <div
          v-if="larkActive"
          class="flex w-full flex-col gap-2 rounded-lg border border-[var(--color-line-soft)] bg-[var(--color-np-btn-bg)] p-3"
        >
          <p v-if="larkPhase === 'starting'" class="m-0 text-[12px] text-[var(--color-mut)]">
            {{ t("settings.profile.larkStarting") }}
          </p>
          <template v-else-if="larkPhase === 'waiting' && larkUrl">
            <p class="m-0 text-[12px] leading-normal text-[var(--color-txt)]">
              {{ t("settings.profile.larkWaiting") }}
            </p>
            <Button variant="outline" size="sm" class="w-fit" @click="openLarkUrl">
              {{ t("settings.profile.larkOpenAuth") }}
              <ExternalLink data-icon="inline-end" />
            </Button>
          </template>
          <p v-else-if="larkPhase === 'done'" class="m-0 text-[12px] text-[var(--color-ok)]">
            {{ t("settings.profile.larkDone", { identity: larkIdentity ? `：${larkIdentity}` : "" }) }}
          </p>
          <p v-else-if="larkPhase === 'cancelled'" class="m-0 text-[12px] text-[var(--color-mut)]">
            {{ t("settings.profile.larkCancelled") }}
          </p>
          <p v-else-if="larkPhase === 'error'" class="m-0 text-[12px] text-[var(--color-danger-fg)]">
            {{ larkError }}
          </p>
          <div class="flex flex-wrap gap-2">
            <Button v-if="larkPhase === 'waiting'" variant="outline" size="sm" @click="cancelLark">
              {{ t("settings.profile.cancelLogin") }}
            </Button>
            <Button v-else size="sm" variant="outline" @click="resetLark">
              {{ larkPhase === "done" ? t("settings.profile.done") : t("settings.profile.back") }}
            </Button>
          </div>
        </div>

        <!-- 登录方式选择（飞书优先 / GitHub） -->
        <div v-else-if="loginChoiceOpen" class="flex w-full flex-col gap-2">
          <div class="grid w-full gap-2 @[460px]/settings:grid-cols-2">
            <Button
              variant="outline"
              class="h-auto w-full flex-col items-start gap-1.5 whitespace-normal rounded-lg border-[var(--color-line-soft)] bg-[var(--color-np-btn-bg)] p-3 text-left font-normal transition-colors duration-[var(--motion-fast)] hover:border-[var(--color-line)] hover:bg-[var(--color-np-btn-bg)] dark:hover:bg-[var(--color-np-btn-bg)]"
              @click="chooseLark"
            >
              <span class="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--color-txt-strong)]">
                <FeishuLogo class="size-4" />
                {{ t("settings.profile.chooseLark") }}
              </span>
              <span class="text-[11px] leading-snug text-[var(--color-mut)]">
                {{ t("settings.profile.chooseLarkDesc") }}
              </span>
            </Button>
            <Button
              variant="outline"
              class="h-auto w-full flex-col items-start gap-1.5 whitespace-normal rounded-lg border-[var(--color-line-soft)] bg-[var(--color-np-btn-bg)] p-3 text-left font-normal transition-colors duration-[var(--motion-fast)] hover:border-[var(--color-line)] hover:bg-[var(--color-np-btn-bg)] dark:hover:bg-[var(--color-np-btn-bg)]"
              @click="chooseGithub"
            >
              <span class="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--color-txt-strong)]">
                <GithubMark class="size-4" />
                GitHub
              </span>
              <span class="text-[11px] leading-snug text-[var(--color-mut)]">
                {{ t("settings.profile.chooseGithubDesc") }}
              </span>
            </Button>
          </div>
          <Button variant="ghost" size="xs" class="w-fit" @click="loginChoiceOpen = false">
            {{ t("settings.profile.back") }}
          </Button>
        </div>

        <div v-else class="flex flex-wrap gap-2">
          <Button size="sm" :disabled="loading" @click="loginChoiceOpen = true">
            {{ loading && !deviceCode ? t("settings.profile.waitingAuth") : t("settings.profile.login") }}
          </Button>
          <Button size="sm" variant="outline" disabled :title="t('settings.profile.syncNeedLoginTitle')">
            {{ t("settings.profile.syncNeedLogin") }}
          </Button>
        </div>
      </CardContent>
    </Card>

    <Card id="set-profile-backup" size="sm" class="settings-card mt-5">
      <CardContent class="flex flex-col gap-2.5 p-4">
        <div class="text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.profile.fileTitle") }}</div>
        <p class="m-0 text-[11px] leading-snug text-[var(--color-mut)]">{{ t("settings.profile.fileDesc") }}</p>
        <label class="flex flex-wrap items-center gap-2 text-[12px] text-[var(--color-txt)]">
          {{ t("settings.profile.filePassword") }}
          <Input v-model="filePassword" type="password" autocomplete="new-password" class="h-8 min-w-44 flex-1" :disabled="fileBusy" :placeholder="t('settings.profile.filePasswordHint')" />
        </label>
        <div class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" :disabled="fileBusy || !filePassword" @click="exportLocalFile">
            {{ t("settings.profile.exportFile") }}
          </Button>
          <Button variant="outline" size="sm" :disabled="fileBusy || !filePassword" @click="previewLocalFile">
            {{ t("settings.profile.previewImport") }}
          </Button>
        </div>
        <p v-if="fileBusy" role="status" class="m-0 text-[11px] text-[var(--color-mut)]">{{ t("settings.profile.fileWorking") }}</p>
        <p v-if="fileError" role="alert" class="m-0 text-[11px] text-[var(--color-danger-fg)]">{{ fileError }}</p>
        <p v-if="fileNotice" role="status" class="m-0 text-[11px] text-[var(--color-ok)]">{{ fileNotice }}</p>
        <div v-if="importSections" class="flex flex-col gap-2 border-t border-[var(--color-line-soft)] pt-2">
          <p class="m-0 text-[11px] text-[var(--color-mut)]">{{ t("settings.profile.importSelectionHint") }}</p>
          <p v-if="!importSections.length" class="m-0 text-[11px] text-[var(--color-mut)]">{{ t("settings.profile.importEmpty") }}</p>
          <label v-for="section in importSections" :key="section.id" class="flex cursor-pointer items-center gap-2 text-[12px] text-[var(--color-txt)]">
            <Checkbox :model-value="selectedSections.includes(section.id)" :disabled="fileBusy" :aria-label="section.label" @update:model-value="toggleImportSection(section.id, $event)" />
            <span>{{ section.label }}</span>
            <span class="text-[11px] text-[var(--color-mut)]">{{ t("settings.profile.sectionCount", { count: section.count }) }}</span>
          </label>
          <Button variant="destructive" size="sm" class="w-fit" :disabled="fileBusy || !selectedSections.length" @click="importConfirmOpen = true">
            {{ t("settings.profile.applyImport") }}
          </Button>
        </div>
      </CardContent>
    </Card>
    <ConfirmDialog
      v-model:open="importConfirmOpen"
      :title="t('settings.profile.importConfirmTitle')"
      :description="t('settings.profile.importConfirmDesc', { count: selectedSections.length })"
      :confirm-label="t('settings.profile.applyImport')"
      :pending="fileBusy"
      @confirm="applyLocalFile"
    />
  </section>
</template>
