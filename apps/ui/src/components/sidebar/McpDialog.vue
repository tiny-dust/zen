<script setup lang="ts">
import { IconPlug, IconChevronDown as ChevronDown, IconChevronRight as ChevronRight, IconDownload as Download, IconLoader2 as Loader2, IconLogin as LogIn, IconPencil as Pencil, IconPlus as Plus, IconRefresh as RefreshCw, IconZoomScan as ScanSearch, IconTrash as Trash2 } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import DangerIconButton from "@/components/base/DangerIconButton.vue";
import { Tag } from "@/components/ui/tag";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { parseNpxCommand } from "@/lib/mcp-npx-command";
import { useAgentStore } from "@/stores/agent";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";

import type { McpDiscoveredServer, McpServerConfig, McpTransport } from "@vela/shared";

const agentStore = useAgentStore();
const chatStore = useChatStore();
const workspaceStore = useWorkspaceStore();
const { mcpStatuses } = storeToRefs(agentStore);

const { t, locale } = useI18n();

const form = ref<{
  name: string;
  transport: McpTransport;
  command: string;
  env: string;
  url: string;
  headers: string;
}>({
  name: "",
  transport: "stdio",
  command: "",
  env: "",
  url: "",
  headers: "",
});
/** 添加/编辑在独立子弹窗里，列表页不长期占位 */
const formOpen = ref(false);
// 正在编辑的服务 id；null 表示表单处于「添加」模式（与 SettingsMcp 一致）
const editingId = ref<string | null>(null);
const formError = ref("");
const serverToRemove = ref<McpServerConfig | null>(null);
const removingServer = ref(false);
const removeError = ref("");

const mcpServers = computed<McpServerConfig[]>(() =>
  mcpStatuses.value.map((item) => item.config),
);

const npxInput = ref("");
const npxError = ref("");
const npxSaving = ref(false);

async function addNpxServer() {
  if (npxSaving.value) return;
  npxError.value = "";
  const parsed = parseNpxCommand(npxInput.value);
  if (!parsed) {
    npxError.value = t("sidebar.mcp.npxInvalid");
    return;
  }
  if (mcpServers.value.some((item) => item.name.toLowerCase() === parsed.name.toLowerCase())) {
    npxError.value = t("sidebar.mcp.npxDuplicate", { name: parsed.name });
    return;
  }
  npxSaving.value = true;
  try {
    await agentStore.saveMcpServers([
      ...mcpServers.value,
      {
        ...parsed,
        id: `${parsed.name}-${Date.now().toString(36)}`,
        transport: "stdio",
        enabled: true,
      },
    ]);
    npxInput.value = "";
    formOpen.value = false;
  } catch {
    npxError.value = t("sidebar.mcp.npxSaveFailed");
  } finally {
    npxSaving.value = false;
  }
}

/** 各服务工具清单的展开状态 */
const expandedIds = ref<Set<string>>(new Set());

/** 工具明细的展开状态（key: serverId:toolName） */
const expandedToolIds = ref<Set<string>>(new Set());

// 刷新仅更新服务数据，展开状态始终由用户控制。
const refreshing = ref(false);
const refreshFailed = ref(false);
async function refreshStatus() {
  if (refreshing.value) return;
  refreshing.value = true;
  refreshFailed.value = false;
  try {
    await agentStore.refreshMcp();
  } catch {
    refreshFailed.value = true;
  } finally {
    refreshing.value = false;
  }
}
onMounted(refreshStatus);

function toggleInSet(set: Set<string>, key: string): Set<string> {
  const next = new Set(set);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  return next;
}

function toggleTools(id: string) {
  expandedIds.value = toggleInSet(expandedIds.value, id);
}

function toggleTool(serverId: string, toolName: string) {
  expandedToolIds.value = toggleInSet(expandedToolIds.value, `${serverId}:${toolName}`);
}

/** inputSchema 参数摘要：参数名/类型/是否必填，不渲染整段 JSON */
function schemaSummary(schema: Record<string, unknown>): string {
  const properties = schema["properties"];
  if (!properties || typeof properties !== "object") {
    return "";
  }
  const props = properties as Record<string, unknown>;
  const requiredList = Array.isArray(schema["required"]) ? schema["required"] : [];
  const required = new Set(
    requiredList.filter((item): item is string => typeof item === "string"),
  );
  const entries = Object.entries(props);
  const parts = entries.slice(0, 6).map(([name, def]) => {
    const type =
      def && typeof def === "object" && typeof (def as { type?: unknown }).type === "string"
        ? (def as { type: string }).type
        : "any";
    return `${name}: ${type}${required.has(name) ? "" : "?"}`;
  });
  return parts.join("，") + (entries.length > 6 ? "…" : "");
}

/** 把表单解析成 McpServerConfig；添加与编辑共用，id 由调用方决定 */
function buildConfigFromForm(): { config: McpServerConfig } | { error: string } {
  const name = form.value.name.trim();
  if (!name) {
    return { error: t("sidebar.mcp.errNameRequired") };
  }
  const base = {
    id: `${name.toLowerCase().replace(/\s+/g, "-")}-${Date.now().toString(36)}`,
    name,
    transport: form.value.transport,
    enabled: true,
  };
  if (form.value.transport === "stdio") {
    const commandLine = form.value.command.trim();
    if (!commandLine) {
      return { error: t("sidebar.mcp.errCommandRequired") };
    }
    const [cmd, ...args] = commandLine.split(/\s+/);
    let env: Record<string, string> | undefined;
    const envRaw = form.value.env.trim();
    if (envRaw) {
      try {
        env = JSON.parse(envRaw) as Record<string, string>;
      } catch {
        return { error: t("sidebar.mcp.errEnvJson") };
      }
    }
    return { config: { ...base, command: cmd ?? commandLine, args, env } };
  }
  const url = form.value.url.trim();
  if (!/^https?:\/\//.test(url)) {
    return { error: t("sidebar.mcp.errUrlRequired") };
  }
  let headers: Record<string, string> | undefined;
  const raw = form.value.headers.trim();
  if (raw) {
    try {
      headers = JSON.parse(raw) as Record<string, string>;
    } catch {
      return { error: t("sidebar.mcp.errHeadersJson") };
    }
  }
  return { config: { ...base, url, headers } };
}

function resetForm() {
  form.value = { name: "", transport: "stdio", command: "", env: "", url: "", headers: "" };
  formError.value = "";
}

/** 打开弹窗（添加模式）：清空表单与 npx 错误，进入页面时的旧状态不会带进来 */
function openAdd() {
  cancelEdit();
  npxError.value = "";
  formOpen.value = true;
}

function closeForm() {
  formOpen.value = false;
  cancelEdit();
}

async function addServer() {
  const parsed = buildConfigFromForm();
  if ("error" in parsed) {
    formError.value = parsed.error;
    return;
  }
  await agentStore.saveMcpServers([...mcpServers.value, parsed.config]);
  closeForm();
}

/** 编辑既有服务（含扫描导入的）：表单预填，保存时保留 id / enabled，其余字段以表单为准 */
function startEdit(config: McpServerConfig) {
  editingId.value = config.id;
  formError.value = "";
  npxError.value = "";
  form.value = {
    name: config.name,
    transport: config.transport,
    command:
      config.transport === "stdio"
        ? [config.command ?? "", ...(config.args ?? [])].filter(Boolean).join(" ")
        : "",
    env: config.env ? JSON.stringify(config.env, null, 2) : "",
    url: config.url ?? "",
    headers: config.headers ? JSON.stringify(config.headers, null, 2) : "",
  };
  formOpen.value = true;
}

function cancelEdit() {
  editingId.value = null;
  resetForm();
}

async function saveEdit() {
  const target = mcpServers.value.find((item) => item.id === editingId.value);
  if (!target) {
    closeForm();
    return;
  }
  const parsed = buildConfigFromForm();
  if ("error" in parsed) {
    formError.value = parsed.error;
    return;
  }
  await agentStore.saveMcpServers(
    mcpServers.value.map((item) =>
      item.id === target.id
        ? { ...parsed.config, id: target.id, enabled: target.enabled }
        : item,
    ),
  );
  closeForm();
}

async function submitForm() {
  if (editingId.value) {
    await saveEdit();
  } else {
    await addServer();
  }
}

async function removeServer() {
  const target = serverToRemove.value;
  if (!target || removingServer.value || !mcpServers.value.some((item) => item.id === target.id)) return;
  removingServer.value = true;
  removeError.value = "";
  try {
    await agentStore.saveMcpServers(mcpServers.value.filter((item) => item.id !== target.id));
    if (editingId.value === target.id) closeForm();
    serverToRemove.value = null;
  } catch (error) {
    removeError.value = error instanceof Error ? error.message : String(error);
  } finally {
    removingServer.value = false;
  }
}

// 扫描其它 AI 工具已配置的 MCP（Codex / Claude / Cursor / VS Code / MiMo / DimAgent 等）并一键导入
const scanBusy = ref(false);
const discovered = ref<McpDiscoveredServer[]>([]);
const scanNote = ref("");

async function runScan() {
  scanBusy.value = true;
  scanNote.value = "";
  try {
    const workspaceRoot =
      workspaceStore.pathOf(chatStore.sessionWorkspaceId) || workspaceStore.activePath;
    discovered.value = await agentStore.scanMcp(workspaceRoot);
    const pending = discovered.value.filter((item) => !item.alreadyImported).length;
    scanNote.value = discovered.value.length
      ? t("sidebar.mcp.scanFound", { total: discovered.value.length, pending })
      : t("sidebar.mcp.scanNone");
  } finally {
    scanBusy.value = false;
  }
}

/** 一键导入：沿用 mcp:set-servers 保存链路写入 ~/.zen/mcp.json；跳过已导入与重名 */
async function importDiscovered(items: McpDiscoveredServer[]) {
  const names = new Set(mcpServers.value.map((item) => item.name));
  const add: McpServerConfig[] = [];
  for (const item of items) {
    if (item.alreadyImported || names.has(item.config.name)) {
      continue;
    }
    names.add(item.config.name);
    add.push({
      ...item.config,
      id: `${item.config.name}-${Date.now().toString(36)}-${add.length}`,
      enabled: true,
    });
  }
  if (!add.length) {
    return;
  }
  await agentStore.saveMcpServers([...mcpServers.value, ...add]);
  await agentStore.refreshMcp();
  const added = new Set(add.map((item) => item.name));
  discovered.value = discovered.value.map((item) =>
    added.has(item.config.name) ? { ...item, alreadyImported: true } : item,
  );
  scanNote.value = t("sidebar.mcp.importedList", { names: add.map((item) => item.name).join("、") });
}

function stateLabel(state: string) {
  if (state === "running") return t("sidebar.mcp.stateRunning");
  if (state === "starting") return t("sidebar.mcp.stateStarting");
  if (state === "needs-auth") return t("sidebar.mcp.stateNeedsAuth");
  if (state === "error") return t("sidebar.mcp.stateError");
  return t("sidebar.mcp.stateStopped");
}

/** needs-auth 行的 OAuth 授权进行中（按服务 id 置忙，防重复点击） */
const authorizingIds = ref<Set<string>>(new Set());

/** 授权失败的按行错误（key: serverId），成功后清除 */
const authorizeErrors = ref<Record<string, string>>({});

async function authorizeServer(id: string) {
  if (authorizingIds.value.has(id)) {
    return;
  }
  const busy = new Set(authorizingIds.value);
  busy.add(id);
  authorizingIds.value = busy;
  try {
    await agentStore.authorizeMcp(id);
    delete authorizeErrors.value[id];
  } catch (error) {
    authorizeErrors.value[id] = error instanceof Error ? error.message : String(error);
  } finally {
    const rest = new Set(authorizingIds.value);
    rest.delete(id);
    authorizingIds.value = rest;
  }
}
</script>

<template>
  <section class="resource-page">
    <header class="resource-heading">
      <div class="min-w-0 flex-1">
        <h2 class="m-0 truncate text-[length:var(--font-size-xl)] font-semibold text-[var(--color-txt-strong)]">
          {{ t("sidebar.mcp.title") }}
        </h2>
        <p class="m-0 mt-1 text-[12px] text-[var(--color-mut)] [overflow-wrap:anywhere]">
          {{ t("sidebar.mcp.descA") }}<code class="font-[family-name:var(--font-mono)]">{{ t("sidebar.mcp.toolPattern") }}</code>{{ t("sidebar.mcp.descB") }}
        </p>
      </div>
      <div class="flex max-w-full flex-wrap items-center gap-1">
        <Button variant="ghost" size="sm" :disabled="scanBusy" @click="runScan">
          <Loader2 v-if="scanBusy" class="size-3.5 animate-spin" />
          <ScanSearch v-else class="size-3.5" />
          {{ scanBusy ? t("sidebar.mcp.scanning") : t("sidebar.mcp.scan") }}
        </Button>
        <Button variant="ghost" size="sm" :disabled="refreshing" :aria-busy="refreshing" @click="refreshStatus">
          <RefreshCw class="size-3.5" :class="{ 'animate-spin': refreshing }" />
          {{ t("sidebar.mcp.refreshStatus") }}
        </Button>
        <Button size="sm" data-testid="mcp-add-open" @click="openAdd">
          <Plus class="size-3.5" />
          {{ t("sidebar.mcp.addServer") }}
        </Button>
      </div>
    </header>

    <div class="flex min-h-0 flex-1 flex-col gap-4 resource-scroll overflow-y-auto">
      <p v-if="refreshFailed" role="alert" class="m-0 text-[13px] text-[var(--color-danger-fg)]">
        {{ t("sidebar.mcp.refreshFailed") }}
      </p>
      <div
        v-if="scanNote || discovered.length"
        class="flex flex-col gap-1.5 rounded-lg border border-[var(--color-line)] px-3 py-2"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-[12px] font-medium text-[var(--color-mut)]">
            {{ t("sidebar.mcp.discoveredTitle") }}
          </span>
          <Button
            v-if="discovered.some((item) => !item.alreadyImported)"
            variant="ghost"
            size="sm"
            @click="importDiscovered(discovered)"
          >
            <Download class="size-3.5" />{{ t("sidebar.mcp.importAll") }}
          </Button>
        </div>
        <p v-if="scanNote" class="m-0 text-[11px] text-[var(--color-dim)]">{{ scanNote }}</p>
        <div v-if="discovered.length" class="flex flex-col gap-1.5">
          <div
            v-for="item in discovered"
            :key="`${item.sourcePath}-${item.config.name}`"
            class="flex items-center gap-2 rounded-lg border border-[var(--color-line-soft)] px-3 py-1.5"
          >
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">
                  {{ item.config.name }}
                </span>
                <Tag size="compact" variant="outline">{{ item.source }}</Tag>
                <Tag size="compact" variant="secondary">{{ item.config.transport }}</Tag>
              </div>
              <p
                class="m-0 mt-0.5 truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--color-dim)]"
                :title="item.sourcePath"
              >
                {{ item.config.transport === "stdio"
                  ? [item.config.command, ...(item.config.args || [])].join(" ")
                  : item.config.url }}
              </p>
            </div>
            <Button
              v-if="!item.alreadyImported"
              variant="ghost"
              size="sm"
              class="flex-none"
              :aria-label="t('sidebar.mcp.importAria', { name: item.config.name })"
              @click="importDiscovered([item])"
            >
              <Download class="size-3.5" />{{ t("sidebar.mcp.import") }}
            </Button>
            <Tag size="compact" v-else variant="secondary">{{ t("sidebar.mcp.imported") }}</Tag>
          </div>
        </div>
      </div>

      <div class="min-w-0">
        <div class="mb-2 text-[12px] font-medium text-[var(--color-mut)]">
          {{ t("sidebar.mcp.configuredCount", { n: mcpStatuses.length }) }}
        </div>
        <div v-if="mcpStatuses.length" class="resource-list">
          <div v-for="item in mcpStatuses" :key="item.config.id" class="resource-row">
            <IconPlug class="resource-icon" aria-hidden="true" />
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-1">
                <div class="min-w-0 flex-[1_1_10rem]">
                  <div class="truncate text-[13px] font-semibold text-[var(--color-txt-strong)]" :title="item.config.name">
                    {{ item.config.name }}
                  </div>
                  <span class="text-[12px] text-[var(--color-mut)]">{{ item.config.transport }}</span>
                </div>
                <span
                  class="mr-1 inline-flex items-center gap-1.5 text-[12px]"
                  :class="item.state === 'running' ? 'text-[var(--color-ok)]' : item.state === 'error' ? 'text-[var(--color-danger-fg)]' : 'text-[var(--color-mut)]'"
                >
                  <span class="size-1.5 rounded-full bg-current" aria-hidden="true" />
                  {{ stateLabel(item.state) }}
                </span>
                <Button
                  v-if="item.state === 'needs-auth'"
                  variant="secondary"
                  size="sm"
                  class="gap-1 px-2 text-[12px]"
                  :disabled="authorizingIds.has(item.config.id)"
                  :aria-label="t('sidebar.mcp.authorizeAria', { name: item.config.name })"
                  @click="authorizeServer(item.config.id)"
                >
                  <Loader2 v-if="authorizingIds.has(item.config.id)" class="size-3 animate-spin" />
                  <LogIn v-else class="size-3" />
                  {{ authorizingIds.has(item.config.id) ? t("sidebar.mcp.authorizing") : t("sidebar.mcp.authorizeLogin") }}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  class="gap-1 px-2 text-[12px] tabular-nums text-[var(--color-mut)]"
                  :aria-label="item.config.name + ' · ' + t('sidebar.mcp.toolCount', { n: item.tools.length })"
                  :aria-expanded="expandedIds.has(item.config.id)"
                  @click="toggleTools(item.config.id)"
                >
                  <ChevronDown v-if="expandedIds.has(item.config.id)" class="size-3" />
                  <ChevronRight v-else class="size-3" />
                  {{ t("sidebar.mcp.toolCount", { n: item.tools.length }) }}
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  :aria-label="t('sidebar.mcp.editAria', { name: item.config.name })"
                  @click="startEdit(item.config)"
                >
                  <Pencil class="size-3.5" />
                </Button>
                <DangerIconButton
                  :label="`${t('sidebar.mcp.removeServer')} ${item.config.name}`"
                  @click="serverToRemove = item.config; removeError = ''"
                >
                  <Trash2 class="size-3.5" />
                </DangerIconButton>
              </div>
              <p v-if="item.error" class="m-0 mt-0.5 text-[11px] text-[var(--color-danger-fg)]">
                {{ item.error }}
              </p>
              <p
                v-if="authorizeErrors[item.config.id]"
                class="m-0 mt-0.5 text-[11px] text-[var(--color-danger-fg)]"
              >
                {{ authorizeErrors[item.config.id] }}
              </p>
              <div
                v-if="expandedIds.has(item.config.id)"
                class="mt-2 flex min-w-0 flex-col gap-1"
              >
                <p
                  v-if="!item.tools.length"
                  class="m-0 text-[11px] text-[var(--color-dim)]"
                >
                  {{ t("sidebar.mcp.noTools") }}
                </p>
                <div v-for="tool in item.tools" :key="tool.name" class="flex min-w-0 flex-col rounded-[var(--radius-sm)] bg-[var(--color-sunken)]">
                  <button
                    type="button"
                    class="flex min-h-8 min-w-0 items-center gap-1.5 rounded px-2 py-1 text-left hover:bg-[var(--color-menu-hover)]"
                    :aria-expanded="expandedToolIds.has(`${item.config.id}:${tool.name}`)"
                    @click="toggleTool(item.config.id, tool.name)"
                  >
                    <ChevronDown
                      v-if="expandedToolIds.has(`${item.config.id}:${tool.name}`)"
                      class="size-3 flex-none text-[var(--color-dim)]"
                    />
                    <ChevronRight v-else class="size-3 flex-none text-[var(--color-dim)]" />
                    <span :title="tool.name" class="truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-txt)]">
                      {{ tool.name }}
                    </span>
                  </button>
                  <div
                    v-if="expandedToolIds.has(`${item.config.id}:${tool.name}`)"
                    class="flex flex-col gap-0.5 pb-0.5 pl-5 pr-1"
                  >
                    <p class="m-0 text-[12px] leading-5 [overflow-wrap:anywhere] text-[var(--color-mut)]">
                      {{ tool.description || t("sidebar.mcp.noDescription") }}
                    </p>
                    <p
                      v-if="schemaSummary(tool.inputSchema)"
                      class="m-0 pb-1 font-[family-name:var(--font-mono)] text-[11px] [overflow-wrap:anywhere] text-[var(--color-dim)]"
                      :title="schemaSummary(tool.inputSchema)"
                    >
                      {{ t("sidebar.mcp.params") }}{{ schemaSummary(tool.inputSchema) }}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <p v-else-if="!refreshing && !refreshFailed" class="m-0 text-[12px] text-[var(--color-mut)]">{{ t("sidebar.mcp.noServers") }}</p>
        <p v-if="removeError" role="alert" class="m-0 mt-2 text-[11px] text-[var(--color-danger-fg)]">{{ removeError }}</p>
      </div>
    </div>
  </section>

  <Dialog
    :open="formOpen"
    @update:open="(next) => { formOpen = next; if (!next) cancelEdit(); }"
  >
    <DialogContent
      data-large-panel="true"
      class="flex max-h-[min(760px,calc(100vh-80px))] w-[min(560px,calc(100vw-48px))] flex-col gap-3 border border-[var(--color-line)] bg-[var(--color-popover)] p-4"
      data-testid="mcp-form-dialog"
    >
      <DialogHeader>
        <DialogTitle class="text-[14px] font-semibold text-[var(--color-txt-strong)]">
          {{ editingId ? t("sidebar.mcp.editServer") : t("sidebar.mcp.addServer") }}
        </DialogTitle>
        <DialogDescription class="text-[11px] leading-normal text-[var(--color-mut)]">
          {{ t("sidebar.mcp.npxHint") }}
        </DialogDescription>
      </DialogHeader>

      <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-1">
        <div v-if="!editingId" class="flex flex-col gap-2" data-testid="mcp-npx-section">
          <div class="text-[12px] font-medium text-[var(--color-mut)]">{{ t("sidebar.mcp.npxTitle") }}</div>
          <div class="flex flex-wrap gap-2">
            <Input
              v-model="npxInput"
              class="h-8 min-w-0 flex-1 text-[13px]"
              :aria-label="t('sidebar.mcp.npxTitle')"
              :placeholder="t('sidebar.mcp.npxPlaceholder')"
              :disabled="npxSaving"
              @keydown.enter="addNpxServer"
            />
            <Button size="sm" :disabled="npxSaving" @click="addNpxServer">
              <Loader2 v-if="npxSaving" class="size-3.5 animate-spin" />
              <Plus v-else class="size-3.5" />{{ t("sidebar.mcp.npxAdd") }}
            </Button>
          </div>
          <p v-if="npxError" role="alert" class="m-0 text-[11px] text-[var(--color-danger-fg)]">{{ npxError }}</p>
        </div>

        <div class="flex flex-col gap-2">
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(150px,200px)]">
            <Input v-model="form.name" class="h-8 text-[13px]" :placeholder="t('sidebar.mcp.namePlaceholder')" />
            <Select v-model="form.transport">
              <SelectTrigger class="h-8 text-[13px]">
                <SelectValue :placeholder="t('sidebar.mcp.transportPlaceholder')" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="stdio">{{ t("sidebar.mcp.transportStdio") }}</SelectItem>
                <SelectItem value="http">{{ t("sidebar.mcp.transportHttp") }}</SelectItem>
                <SelectItem value="sse">{{ t("sidebar.mcp.transportSse") }}</SelectItem>
              </SelectContent>
            </Select>
            <template v-if="form.transport === 'stdio'">
              <Input
                v-model="form.command"
                class="h-8 text-[13px] sm:col-span-2"
                :placeholder="t('sidebar.mcp.commandPlaceholder')"
                @keydown.enter="submitForm"
              />
              <Input
                v-model="form.env"
                class="h-8 text-[13px] sm:col-span-2"
                :placeholder="t('sidebar.mcp.envPlaceholder')"
                @keydown.enter="submitForm"
              />
            </template>
            <template v-else>
              <Input
                v-model="form.url"
                class="h-8 text-[13px] sm:col-span-2"
                placeholder="https://…"
                @keydown.enter="submitForm"
              />
              <Input
                v-model="form.headers"
                class="h-8 text-[13px] sm:col-span-2"
                :placeholder="t('sidebar.mcp.headersPlaceholder')"
                @keydown.enter="submitForm"
              />
            </template>
          </div>
          <p v-if="formError" role="alert" class="m-0 text-[11px] text-[var(--color-danger-fg)]">{{ formError }}</p>
        </div>
      </div>

      <DialogFooter class="flex-none gap-1.5">
        <Button variant="ghost" size="sm" @click="closeForm">{{ t("common.cancel") }}</Button>
        <Button size="sm" @click="submitForm">
          <Plus v-if="!editingId" class="size-3.5" />{{ editingId ? t("common.save") : t("sidebar.mcp.add") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <ConfirmDialog
    :open="!!serverToRemove"
    :title="`${t('sidebar.mcp.removeServer')} ${serverToRemove?.name ?? ''}${locale.startsWith('zh') ? '？' : '?'}`"
    :description="locale.startsWith('zh')
      ? `将移除 ${serverToRemove?.name ?? ''} 的 MCP 服务配置并断开连接，操作不可撤销。`
      : `This removes the MCP configuration for ${serverToRemove?.name ?? ''} and disconnects it. This cannot be undone.`"
    :confirm-label="t('sidebar.mcp.removeServer')"
    :pending="removingServer"
    @update:open="(value) => { if (!value) serverToRemove = null; }"
    @confirm="removeServer"
  />
</template>
