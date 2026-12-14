<script setup lang="ts">
import type { RemoteWorkMemoryDirectory, RemoteWorkMemoryEntry } from "@vela/shared";
import { IconPlus as Plus, IconRefresh as RefreshCw } from "@tabler/icons-vue";
import { computed, shallowRef, watch } from "vue";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { remoteCopy } from "./copy";
import type { RemoteWorkMemoryInput } from "./useRemote";

/**
 * 飞书集成记忆子页：条目与可选项全部来自桌面投影。
 * 目录只用 token 选（显示相对标签），手机既不显示也收不到绝对路径。
 */
const props = defineProps<{
  entries: RemoteWorkMemoryEntry[];
  roots: RemoteWorkMemoryDirectory[];
  loading: boolean;
  busy: boolean;
  error: string;
  readOnly: boolean;
  online: boolean;
  /** 保存成功计数：变化即收起表单，避免用本地状态猜服务端结果。 */
  saved: number;
}>();

const emit = defineEmits<{
  refresh: [];
  save: [input: RemoteWorkMemoryInput, done: (ok: boolean) => void];
  remove: [id: string];
}>();

const copy = remoteCopy.tasks.feishu.memory;
const formOpen = shallowRef(false);
const editingId = shallowRef<string | null>(null);
const projectName = shallowRef("");
const aliases = shallowRef("");
const currentVersion = shallowRef("");
const dirToken = shallowRef("");
const enabled = shallowRef(true);
const formError = shallowRef("");
const pendingRemove = shallowRef<string | null>(null);

/** 目录树拍平成选项：标签相对授权根目录，根目录本身用「授权目录」占位。 */
const dirOptions = computed(() => {
  const options: { token: string; label: string }[] = [];
  const walk = (nodes: RemoteWorkMemoryDirectory[], prefix: string) => {
    for (const node of nodes) {
      const name = node.label || copy.rootLabel;
      const label = prefix ? `${prefix} / ${name}` : name;
      options.push({ token: node.token, label });
      if (node.children?.length) walk(node.children, label);
    }
  };
  walk(props.roots, "");
  return options;
});

function reset() {
  formOpen.value = false;
  editingId.value = null;
  projectName.value = "";
  aliases.value = "";
  currentVersion.value = "";
  dirToken.value = "";
  enabled.value = true;
  formError.value = "";
}

function startCreate() {
  reset();
  formOpen.value = true;
}

function startEdit(entry: RemoteWorkMemoryEntry) {
  reset();
  formOpen.value = true;
  editingId.value = entry.id;
  projectName.value = entry.projectName;
  aliases.value = entry.aliases.join(", ");
  currentVersion.value = entry.currentVersion ?? "";
  dirToken.value = entry.dirToken ?? "";
  enabled.value = entry.enabled;
}

function aliasList() {
  return aliases.value.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
}

/** 未选目录或没填项目名就不提交：目录必须来自桌面下发的 token。 */
function submit() {
  if (props.busy) return;
  const name = projectName.value.trim();
  if (!name) { formError.value = copy.requiredName; return; }
  if (!dirToken.value) { formError.value = copy.requiredDir; return; }
  formError.value = "";
  emit("save", {
    ...(editingId.value ? { id: editingId.value } : {}),
    projectName: name,
    aliases: aliasList(),
    currentVersion: currentVersion.value.trim() || null,
    enabled: enabled.value,
    dirToken: dirToken.value,
  }, (ok) => { if (ok) reset(); });
}

/** 启用开关走同一条保存接口；目录不可用的条目不能改，只能重选目录。 */
function toggle(entry: RemoteWorkMemoryEntry, value: boolean) {
  if (props.busy || !entry.dirToken) return;
  emit("save", {
    id: entry.id,
    projectName: entry.projectName,
    aliases: entry.aliases,
    currentVersion: entry.currentVersion,
    enabled: value,
    dirToken: entry.dirToken,
  }, () => undefined);
}

watch(() => props.saved, () => reset());

function dirLabel(entry: RemoteWorkMemoryEntry) {
  return entry.dirLabel || copy.directoryUnavailable;
}
</script>

<template>
  <div class="remote-memory" :aria-label="copy.title">
    <div class="remote-context">
      <div class="remote-context-copy">
        <p class="remote-context-eyebrow">{{ copy.eyebrow }}</p>
        <h2 class="remote-context-title">{{ copy.title }}</h2>
        <p class="remote-context-meta">{{ copy.count.replace("{n}", String(entries.length)) }}</p>
      </div>
      <Button variant="ghost" size="icon-lg" :aria-label="copy.readFailed" :disabled="loading" @click="emit('refresh')">
        <RefreshCw aria-hidden="true" />
      </Button>
    </div>

    <p v-if="error" class="remote-memory-error" role="alert">{{ error }}</p>

    <Button
      v-if="!readOnly && online"
      variant="outline"
      class="remote-memory-add"
      :disabled="busy"
      @click="startCreate"
    >
      <Plus aria-hidden="true" />
      <span>{{ copy.add }}</span>
    </Button>

    <form v-if="formOpen" class="remote-memory-form" @submit.prevent="submit">
      <p class="remote-memory-form-title">{{ editingId ? copy.edit : copy.add }}</p>
      <label class="remote-memory-field">
        <span>{{ copy.projectName }}</span>
        <Input v-model="projectName" :placeholder="copy.projectNamePlaceholder" :disabled="busy" enterkeyhint="done" />
      </label>
      <label class="remote-memory-field">
        <span>{{ copy.aliases }}</span>
        <Input v-model="aliases" :placeholder="copy.aliasesPlaceholder" :disabled="busy" />
        <span class="remote-memory-hint">{{ copy.aliasesHint }}</span>
      </label>
      <label class="remote-memory-field">
        <span>{{ copy.version }}</span>
        <Input v-model="currentVersion" :placeholder="copy.versionPlaceholder" :disabled="busy" />
      </label>
      <div class="remote-memory-field">
        <span>{{ copy.directory }}</span>
        <Select v-model="dirToken" :disabled="busy || !dirOptions.length">
          <SelectTrigger :aria-label="copy.directory">
            <SelectValue :placeholder="dirOptions.length ? copy.directoryPlaceholder : copy.rootLabel" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="option in dirOptions" :key="option.token" :value="option.token">{{ option.label }}</SelectItem>
          </SelectContent>
        </Select>
        <span v-if="!dirOptions.length" class="remote-memory-hint">{{ copy.directoryUnavailable }}</span>
      </div>
      <label class="remote-memory-toggle">
        <span>{{ copy.enabled }}</span>
        <Switch :model-value="enabled" :disabled="busy" @update:model-value="(value) => { enabled = value === true; }" />
        <span class="remote-memory-hint">{{ copy.enabledHint }}</span>
      </label>
      <p v-if="formError" class="remote-memory-error" role="alert">{{ formError }}</p>
      <div class="remote-memory-form-actions">
        <Button type="submit" :disabled="busy">{{ busy ? copy.saving : copy.save }}</Button>
        <Button variant="ghost" type="button" :disabled="busy" @click="reset">{{ copy.cancel }}</Button>
      </div>
    </form>

    <p v-if="loading && !entries.length" class="remote-empty" role="status">{{ copy.loading }}</p>
    <div v-else-if="!entries.length" class="remote-empty">
      <p class="remote-memory-empty-title">{{ copy.empty }}</p>
      <p class="remote-memory-hint">{{ copy.emptyHint }}</p>
    </div>
    <ul v-else class="remote-memory-list">
      <li v-for="entry in entries" :key="entry.id" class="remote-memory-item">
        <div class="remote-memory-head">
          <div class="remote-memory-copy">
            <p class="remote-memory-name">{{ entry.projectName }}</p>
            <p class="remote-memory-meta">
              <span>{{ copy.version }}：{{ entry.currentVersion || copy.noDirectory }}</span>
              <span aria-hidden="true">·</span>
              <span>{{ dirLabel(entry) }}</span>
            </p>
            <p v-if="entry.aliases.length" class="remote-memory-meta">{{ copy.aliases }}：{{ entry.aliases.join(" / ") }}</p>
          </div>
          <Switch
            :model-value="entry.enabled"
            :disabled="busy || !entry.dirToken || readOnly || formOpen"
            :aria-label="copy.enabled"
            @update:model-value="(value) => toggle(entry, value === true)"
          />
        </div>
        <div v-if="!readOnly" class="remote-memory-actions">
          <Button variant="ghost" size="sm" :disabled="busy" @click="startEdit(entry)">{{ copy.edit }}</Button>
          <template v-if="pendingRemove === entry.id">
            <Button size="sm" :disabled="busy" @click="emit('remove', entry.id); pendingRemove = null">{{ copy.remove }}</Button>
            <Button variant="ghost" size="sm" :disabled="busy" @click="pendingRemove = null">{{ copy.cancel }}</Button>
          </template>
          <Button v-else variant="ghost" size="sm" :disabled="busy" @click="pendingRemove = entry.id">{{ copy.remove }}</Button>
        </div>
        <p v-if="pendingRemove === entry.id" class="remote-memory-hint">{{ copy.removeBody }}</p>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.remote-memory { display: flex; flex: 1; flex-direction: column; gap: 12px; min-height: 0; width: 100%; }
.remote-context { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 16px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-context-copy { min-width: 0; }
.remote-context-eyebrow { margin: 0 0 4px; color: var(--color-mut); font-size: 11px; font-weight: 600; letter-spacing: .08em; }
.remote-context-title { margin: 0; color: var(--color-txt-strong); font-size: 20px; font-weight: 650; letter-spacing: -.02em; }
.remote-context-meta { margin: 6px 0 0; color: var(--color-mut); font-size: 12px; }
.remote-memory-error { margin: 0; padding: 10px 14px; border: 1px solid var(--color-danger-fg); border-radius: var(--radius-lg); background: var(--color-danger-bg); color: var(--color-danger-fg); font-size: 13px; line-height: 1.6; }
.remote-memory-add { align-self: flex-start; }
.remote-memory-form { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-memory-form-title { margin: 0; color: var(--color-txt-strong); font-size: 14px; font-weight: 600; }
.remote-memory-field { display: flex; flex-direction: column; gap: 6px; color: var(--color-mut); font-size: 12px; }
.remote-memory-toggle { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; color: var(--color-mut); font-size: 12px; }
.remote-memory-toggle > span:first-child { flex: none; }
.remote-memory-form-actions { display: flex; gap: 8px; }
.remote-memory-hint { margin: 0; color: var(--color-mut); font-size: 11px; line-height: 1.6; }
.remote-memory-list { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; }
.remote-memory-item { display: flex; flex-direction: column; gap: 8px; padding: 14px 16px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-memory-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.remote-memory-copy { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.remote-memory-name { margin: 0; color: var(--color-txt-strong); font-size: 14px; font-weight: 600; }
.remote-memory-meta { margin: 0; color: var(--color-mut); font-size: 12px; line-height: 1.6; }
.remote-memory-actions { display: flex; flex-wrap: wrap; gap: 4px; }
.remote-memory-empty-title { margin: 0; color: var(--color-txt-strong); font-size: 14px; font-weight: 550; }
.remote-empty { margin: 0; padding: 32px 18px; border: 1px dashed var(--color-line); border-radius: var(--radius-lg); text-align: center; }
</style>
