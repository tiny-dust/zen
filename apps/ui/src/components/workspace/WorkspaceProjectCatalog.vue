<script setup lang="ts">
import { Coffee, Code2, Leaf, RefreshCw } from "@lucide/vue";
import { IconBrandNodejs, IconBrandNuxt, IconBrandPython, IconBrandVue } from "@tabler/icons-vue";
import type { WorkspaceProject, WorkspaceProjectPlugin, WorkspaceProjectLaunchResult } from "@zen/shared";
import { computed, ref, watch } from "vue";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { useManagedServicesStore } from "@/stores/managed-services";

const props = defineProps<{ workspaceId: string; sessionId?: string }>();
const services = useManagedServicesStore();
const projects = ref<WorkspaceProject[]>([]);
const truncated = ref(false);
const scannedDirectories = ref(0);
const plugins = ref<WorkspaceProjectPlugin[]>([]);
const loading = ref(false);
const working = ref(false);
const error = ref("");
const creating = ref(false);
const manifest = ref({ id: "", name: "", language: "", framework: "", icon: "code" as WorkspaceProjectPlugin["icon"], markers: "", dependencies: "", commands: "" });
const conflict = ref<{ project: WorkspaceProject; command: WorkspaceProject["commands"][number]; result: Extract<WorkspaceProjectLaunchResult, { ok: false }> } | null>(null);
const trust = ref<{ project: WorkspaceProject; command: WorkspaceProject["commands"][number]; choice?: "reuse" | "new-port"; message: string } | null>(null);
const trustPort = ref("");
const portEdits = ref<Record<string, string>>({});
const stopTarget = ref<ReturnType<typeof instanceFor> | null>(null);
const active = new Set(["reserved", "starting", "ready", "unhealthy", "stopping", "cleanup-unconfirmed", "unknown"]);
const instances = computed(() => services.instancesForWorkspace(props.workspaceId).filter(item => active.has(item.status)));
const runningCount = computed(() => instances.value.filter(item => ["ready", "unhealthy", "starting"].includes(item.status)).length);
const iconOf = (icon: WorkspaceProject["icon"]) => ({ java: Coffee, spring: Leaf, node: IconBrandNodejs, nuxt: IconBrandNuxt, vue: IconBrandVue, python: IconBrandPython, code: Code2 })[icon];
function instanceFor(project: WorkspaceProject, command: WorkspaceProject["commands"][number]) {
  return instances.value.find(item => item.cwd === project.path && (item.command === command.command || item.command.startsWith(`${command.command} -- --port `)));
}
function portKey(project: WorkspaceProject, command: WorkspaceProject["commands"][number]) { return `${project.path}\0${command.command}`; }
function canEditPort(project: WorkspaceProject, command: WorkspaceProject["commands"][number]) {
  return ["dev", "start", "spring-boot:run", "bootRun"].includes(command.name) || project.pluginId === "python" && /Uvicorn$/.test(command.name) || !!command.port;
}
function api() { if (!window.zen?.workspaceManagement) throw new Error("工作区管理连接不可用"); return window.zen.workspaceManagement; }
async function load() {
  if (!props.workspaceId || loading.value) return;
  loading.value = true; error.value = "";
  try {
    const workspaceApi = api();
    const [scan, installed] = await Promise.all([workspaceApi.projects(props.workspaceId), workspaceApi.projectPlugins()]);
    projects.value = scan.projects; truncated.value = scan.truncated; scannedDirectories.value = scan.scannedDirectories; plugins.value = installed;
  } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { loading.value = false; }
}
watch(() => props.workspaceId, () => { projects.value = []; truncated.value = false; void load(); }, { immediate: true });
async function launch(project: WorkspaceProject, command: WorkspaceProject["commands"][number], choice?: "reuse" | "new-port", runtimePolicy?: "conservative" | "confirmed-read-only") {
  if (!props.sessionId || working.value) return;
  working.value = true; error.value = "";
  try {
    const enteredPort = runtimePolicy === "confirmed-read-only" ? trustPort.value.trim() : portEdits.value[portKey(project, command)]?.trim();
    const portOverride = enteredPort ? Number(enteredPort) : undefined;
    const result = await api().launchProjectCommand({ workspaceId: props.workspaceId, sessionId: props.sessionId, projectPath: project.path, command: command.command,
      ...(choice ? { choice } : {}), ...(runtimePolicy ? { runtimePolicy } : {}), ...(portOverride !== undefined ? { portOverride } : {}) });
    if (result.ok) { conflict.value = null; trust.value = null; await services.load(props.workspaceId); }
    else if (result.code === "choice-required") conflict.value = { project, command, result };
    else if (result.code === "trust-required") {
      if (!trust.value || trust.value.project.path !== project.path || trust.value.command.command !== command.command)
        trustPort.value = portEdits.value[portKey(project, command)] || (command.port ? String(command.port) : "");
      trust.value = { project, command, choice, message: result.error };
    }
    else { error.value = result.error; conflict.value = null; }
  } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { working.value = false; }
}
async function install() {
  if (working.value) return;
  const commands = manifest.value.commands.split("\n").map(line => line.trim()).filter(Boolean).map(line => {
    const separator = line.indexOf("=");
    const label = separator > 0 ? line.slice(0, separator).trim() : "";
    const port = /^(.*):(\d{1,5})$/.exec(label);
    return { name: port ? port[1]!.trim() : label, command: separator > 0 ? line.slice(separator + 1).trim() : "", ...(port ? { port: Number(port[2]) } : {}) };
  });
  if (commands.some(item => !item.name || !item.command)) { error.value = "命令每行填写为 名称=命令"; return; }
  working.value = true; error.value = "";
  try {
    const result = await api().installProjectPlugin({ id: manifest.value.id.trim(), name: manifest.value.name.trim(), language: manifest.value.language.trim(), framework: manifest.value.framework.trim(), icon: manifest.value.icon,
      markers: manifest.value.markers.split(",").map(value => value.trim()).filter(Boolean),
      dependencies: manifest.value.dependencies.split(",").map(value => value.trim()).filter(Boolean), commands });
    if (!result.ok) error.value = result.error || "安装插件失败";
    else { creating.value = false; manifest.value = { id: "", name: "", language: "", framework: "", icon: "code", markers: "", dependencies: "", commands: "" }; await load(); }
  } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { working.value = false; }
}
async function remove(plugin: WorkspaceProjectPlugin) {
  if (working.value || plugin.builtin) return;
  working.value = true; error.value = "";
  try { const result = await api().removeProjectPlugin(plugin.id); if (!result.ok) error.value = result.error || "删除失败"; else await load(); }
  catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { working.value = false; }
}
</script>

<template>
  <section class="catalog" aria-label="工作区项目与脚本">
    <div class="catalog-heading"><div><h3>工作区项目</h3><p class="meta">自动识别目录、框架和启动脚本 · 正在运行 {{ runningCount }} 个服务</p></div><Button variant="ghost" size="icon-xs" aria-label="重新扫描项目" :disabled="loading" @click="load"><RefreshCw class="size-3.5" /></Button></div>
    <p v-if="loading" class="meta" role="status">正在扫描项目…</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="truncated" class="error" role="alert">已扫描 {{ scannedDirectories }} 个目录，仍有目录未扫描。请缩小工作区或拆分为多个工作区后刷新。</p>
    <p v-if="!loading && !projects.length" class="meta">未识别到项目。可安装检测插件来识别新的框架。</p>
    <article v-for="project in projects" :key="project.path" class="project">
      <div class="project-title"><component :is="iconOf(project.icon)" class="size-4 shrink-0" aria-hidden="true" /><strong>{{ project.name }}</strong><Tag size="compact" variant="outline">{{ project.language }}</Tag><Tag size="compact" variant="outline">{{ project.framework }}</Tag></div>
      <p class="meta path">{{ project.relativePath }}</p>
      <div v-for="command in project.commands" :key="command.command" class="script">
        <div class="script-label"><strong>{{ command.name }}</strong><span class="meta mono">{{ command.command || '手动添加启动命令' }}</span><span v-if="command.script" class="meta mono script-body" :title="command.script">{{ command.script }}</span></div>
        <input v-if="!instanceFor(project, command) && canEditPort(project, command)" v-model="portEdits[portKey(project, command)]" class="port-input" type="number" min="1" max="65535" :placeholder="command.port ? String(command.port) : '端口'" :aria-label="`${project.name} ${command.name} 监听端口`" />
        <span v-if="instanceFor(project, command)" class="meta">{{ instanceFor(project, command)?.ports.join(", ") || "端口未检测" }}</span>
        <Button v-if="instanceFor(project, command)" variant="outline" size="xs" :disabled="working || !sessionId || services.protectedByOther(instanceFor(project, command)!, sessionId)" @click="stopTarget = instanceFor(project, command)">停止</Button>
        <Button v-else size="xs" :disabled="working || !sessionId || !command.command" :title="!command.command ? '脚本名含命令行特殊字符，请在服务配置中手动添加' : undefined" @click="launch(project, command)">启动</Button>
      </div>
    </article>
    <div v-if="conflict" class="conflict" role="alert"><strong>{{ conflict.project.name }} · {{ conflict.command.name }}</strong><p>{{ conflict.result.error }}</p><p class="meta">当前端口 {{ conflict.result.ports?.join(", ") || "未检测" }}，其他会话 {{ conflict.result.consumers?.length || 0 }} 个</p><div class="actions"><Button size="xs" :disabled="working" @click="launch(conflict.project, conflict.command, 'reuse')">复用现有服务</Button><Button variant="outline" size="xs" :disabled="working" @click="launch(conflict.project, conflict.command, 'new-port')">新端口启动</Button><Button variant="ghost" size="xs" @click="conflict = null">取消</Button></div></div>
    <div v-if="trust" class="conflict" role="alert"><strong>确认服务源码访问方式</strong><p>{{ trust.message }}</p><p class="meta">“只读共享”允许其他会话复用此进程，并不会隔离或阻止程序写文件。只有你检查过命令及启动代码、确认不会修改源码时才选择。可在下方停止实例并删除服务定义以撤销。</p><label class="meta">监听端口 <input v-model="trustPort" type="number" min="1" max="65535" placeholder="共享时必填" /></label><div class="actions"><Button variant="outline" size="xs" :disabled="working" @click="launch(trust.project, trust.command, trust.choice, 'conservative')">保守启动（不共享）</Button><Button size="xs" :disabled="working || !/^\d+$/.test(trustPort) || Number(trustPort) < 1 || Number(trustPort) > 65535" @click="launch(trust.project, trust.command, trust.choice, 'confirmed-read-only')">已检查，允许只读共享</Button><Button variant="ghost" size="xs" @click="trust = null">取消</Button></div></div>
    <div class="plugins"><div class="catalog-heading"><h3>项目检测插件</h3><Button variant="outline" size="xs" @click="creating = !creating">{{ creating ? "取消" : "创建插件" }}</Button></div><p class="meta">声明标记文件、依赖名和命令。插件清单保存在用户目录，不执行插件代码。</p>
      <div v-if="creating" class="plugin-form"><input v-model="manifest.id" placeholder="插件 ID，如 my-framework" aria-label="插件 ID" /><input v-model="manifest.name" placeholder="名称" aria-label="插件名称" /><input v-model="manifest.language" placeholder="语言" aria-label="语言" /><input v-model="manifest.framework" placeholder="框架" aria-label="框架" /><select v-model="manifest.icon" aria-label="图标"><option v-for="icon in ['code','node','vue','nuxt','java','spring','python']" :key="icon" :value="icon">{{ icon }}</option></select><input v-model="manifest.markers" placeholder="标记文件，逗号分隔，如 pyproject.toml" aria-label="标记文件" /><input v-model="manifest.dependencies" placeholder="依赖名，逗号分隔，可选" aria-label="依赖名" /><textarea v-model="manifest.commands" rows="3" placeholder="每行：名称:端口=命令（端口可选）" aria-label="启动命令" /><Button size="xs" :disabled="working" @click="install">安装插件</Button></div>
      <div v-for="plugin in plugins" :key="plugin.id" class="plugin-row"><span>{{ plugin.name }}</span><span class="meta">{{ plugin.markers.join(", ") }}</span><Button v-if="!plugin.builtin" variant="ghost" size="xs" :disabled="working" @click="remove(plugin)">删除</Button></div>
    </div>
    <div v-if="stopTarget" class="conflict" role="alert"><strong>停止共享服务？</strong><p>停止 {{ stopTarget.name }} 将影响当前所有会话消费者（{{ stopTarget.consumers.filter(id => !id.startsWith('keepalive:')).length }} 个）。</p><div class="actions"><Button variant="destructive" size="xs" :disabled="services.pending" @click="async () => { if (stopTarget && await services.stop(stopTarget.id, sessionId)) stopTarget = null; }">确认停止</Button><Button variant="ghost" size="xs" @click="stopTarget = null">取消</Button></div></div>
  </section>
</template>

<style scoped>
.catalog { padding:16px 0; border-bottom:1px solid var(--color-line-soft); } .catalog-heading,.project-title,.script,.actions,.plugin-row { display:flex; align-items:center; gap:8px; min-width:0; } .catalog-heading { justify-content:space-between; } .project-title { flex-wrap:wrap; } h3,p { margin:0; } h3 { font-size:13px; font-weight:600; } strong { font-size:12px; } .meta { color:var(--color-mut); font-size:11px; line-height:1.6; } .mono { font-family:var(--font-mono); } .path { overflow-wrap:anywhere; } .error { color:var(--color-err); font-size:12px; } .project { padding:11px 0; border-bottom:1px solid var(--color-line-soft); } .script { padding:6px 0 0 23px; flex-wrap:wrap; } .script-label { display:flex; flex:1; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; overflow-wrap:anywhere; } .script-body { max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .port-input,.conflict input { width:72px; min-width:0; padding:4px 6px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); color:var(--color-txt); font-size:11px; } .conflict { margin:12px 0; padding:12px; border:1px solid var(--color-line-soft); border-radius:var(--radius-md); background:var(--color-sunken); font-size:12px; } .actions { margin-top:8px; flex-wrap:wrap; } .plugins { padding-top:16px; } .plugin-form { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; padding:10px 0; } .plugin-form input,.plugin-form select,.plugin-form textarea { min-width:0; padding:6px 8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); color:var(--color-txt); font:12px/1.4 inherit; } .plugin-form textarea { grid-column:1/-1; } .plugin-row { padding:5px 0; font-size:11px; } .plugin-row .meta { flex:1; overflow-wrap:anywhere; }
</style>
