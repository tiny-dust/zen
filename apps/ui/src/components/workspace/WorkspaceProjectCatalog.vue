<script setup lang="ts">
import { ChevronDown, ChevronRight, Coffee, Code2, Leaf, Plus, RefreshCw, Star, Trash2 } from "@lucide/vue";
import { IconBrandNuxt } from "@tabler/icons-vue";
import type { WorkspaceProject, WorkspaceProjectGroup, WorkspaceProjectOrganization, WorkspaceProjectPlugin, WorkspaceProjectLaunchResult } from "@zen/shared";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import nodeIcon from "@/assets/charmed-icons/icons/node.svg?url";
import pythonIcon from "@/assets/charmed-icons/icons/python.svg?url";
import vueIcon from "@/assets/charmed-icons/icons/vue.svg?url";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { i18n } from "@/locales";
import { useManagedServicesStore } from "@/stores/managed-services";

const props = defineProps<{ workspaceId: string; sessionId?: string }>();
const services = useManagedServicesStore();
const projects = ref<WorkspaceProject[]>([]);
const truncated = ref(false);
const scannedDirectories = ref(0);
const plugins = ref<WorkspaceProjectPlugin[]>([]);
const emptyOrganization = (): WorkspaceProjectOrganization => ({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true });
const organization = ref<WorkspaceProjectOrganization>(emptyOrganization());
const creatingGroup = ref(false);
const newGroupName = ref("");
const editingGroupId = ref("");
const editingGroupName = ref("");
const managingGroupId = ref("");
const savingOrganization = ref(false);
const expandedProjects = ref<string[]>([]);
const expandedScripts = ref<string[]>([]);
const pluginsOpen = ref(false);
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
const runningInstances = computed(() => [...new Map(instances.value.map(item => [item.id, item])).values()]);
const currentSessionProjects = computed(() => new Set(projects.value.filter(project => instances.value.some(instance => instance.cwd === project.path && instance.consumers.includes(props.sessionId || ""))).map(project => project.relativePath)));
const groupedPaths = computed(() => new Set(organization.value.groups.flatMap(group => group.projectPaths)));
const orderedGroups = computed(() => [...organization.value.groups].sort((a, b) => Number(b.pinned) - Number(a.pinned)));
const otherProjects = computed(() => sortedProjects(projects.value.filter(project => !groupedPaths.value.has(project.relativePath))));
const catalogSections = computed(() => [
  ...orderedGroups.value.map(group => ({ id: group.id, name: group.name, group, projects: groupProjects(group), collapsed: isGroupCollapsed(group) })),
  { id: "other", name: "其他项目", group: null, projects: otherProjects.value, collapsed: organization.value.otherCollapsed },
]);
function sortedProjects(items: WorkspaceProject[]) { return [...items].sort((a, b) => Number(organization.value.pinnedProjectPaths.includes(b.relativePath)) - Number(organization.value.pinnedProjectPaths.includes(a.relativePath)) || a.relativePath.localeCompare(b.relativePath)); }
function groupProjects(group: WorkspaceProjectGroup) { return sortedProjects(projects.value.filter(project => group.projectPaths.includes(project.relativePath))); }
function isGroupCollapsed(group: WorkspaceProjectGroup) { return group.collapsed && (group.collapseSetByUser === true || !group.projectPaths.some(path => currentSessionProjects.value.has(path))); }
function runningProjectName(cwd: string) { return projects.value.find(project => project.path === cwd)?.name || cwd.split(/[\\/]/).pop() || cwd; }
function runningStatus(status: string) { return i18n.global.t(`workspaceManagement.statuses.${status}`); }
function iconOf(icon: WorkspaceProject["icon"]) {
  if (icon === "java") return Coffee;
  if (icon === "spring") return Leaf;
  if (icon === "nuxt") return IconBrandNuxt;
  return Code2;
}
function imageOf(icon: WorkspaceProject["icon"]) {
  if (icon === "node") return nodeIcon;
  if (icon === "vue") return vueIcon;
  if (icon === "python") return pythonIcon;
  return "";
}
function instancesForCommand(project: WorkspaceProject, command: WorkspaceProject["commands"][number]) {
  return instances.value.filter(item => item.cwd === project.path && (item.command === command.command || item.command.startsWith(`${command.command} -- --port `)));
}
function instanceFor(project: WorkspaceProject, command: WorkspaceProject["commands"][number]) { return instancesForCommand(project, command)[0]; }
function projectPorts(project: WorkspaceProject) { return [...new Set(instances.value.filter(item => item.cwd === project.path).flatMap(item => item.ports))]; }
function orderedCommands(project: WorkspaceProject) {
  const rank = (name: string) => ["dev", "preview", "build"].indexOf(name);
  return [...project.commands].sort((a, b) => {
    const aRank = rank(a.name);
    const bRank = rank(b.name);
    return (aRank < 0 ? 3 : aRank) - (bRank < 0 ? 3 : bRank);
  });
}
function visibleCommands(project: WorkspaceProject) { return expandedScripts.value.includes(project.path) ? orderedCommands(project) : orderedCommands(project).slice(0, 3); }
function hiddenCommands(project: WorkspaceProject) { return orderedCommands(project).slice(3); }
function toggleScripts(path: string) { expandedScripts.value = expandedScripts.value.includes(path) ? expandedScripts.value.filter(item => item !== path) : [...expandedScripts.value, path]; }
function toggleProject(path: string) {
  expandedProjects.value = expandedProjects.value.includes(path)
    ? expandedProjects.value.filter(item => item !== path)
    : [...expandedProjects.value, path];
}
function portKey(project: WorkspaceProject, command: WorkspaceProject["commands"][number]) { return `${project.path}\0${command.command}`; }
function canEditPort(project: WorkspaceProject, command: WorkspaceProject["commands"][number]) {
  return ["dev", "start", "spring-boot:run", "bootRun"].includes(command.name) || project.pluginId === "python" && /Uvicorn$/.test(command.name) || !!command.port;
}
function api() { if (!window.zen?.workspaceManagement) throw new Error("工作区管理连接不可用"); return window.zen.workspaceManagement; }
async function load() {
  const workspaceId = props.workspaceId;
  if (!workspaceId) return;
  const request = ++loadVersion;
  const organizationRequest = ++organizationReadVersion;
  loading.value = true; error.value = "";
  try {
    const workspaceApi = api();
    const [scan, installed, savedOrganization] = await Promise.all([workspaceApi.projects(workspaceId), workspaceApi.projectPlugins(), workspaceApi.projectOrganization?.(workspaceId) ?? Promise.resolve(emptyOrganization())]);
    if (request !== loadVersion || workspaceId !== props.workspaceId) return;
    projects.value = scan.projects; truncated.value = scan.truncated; scannedDirectories.value = scan.scannedDirectories; plugins.value = installed;
    if (organizationRequest === organizationReadVersion) organization.value = savedOrganization;
    const retained = expandedProjects.value.filter(path => scan.projects.some(project => project.path === path));
    const activeProject = scan.projects.find(project => projectPorts(project).length);
    expandedProjects.value = retained.length ? retained : [activeProject, ...scan.projects.filter(project => project.path !== activeProject?.path)].filter((project): project is WorkspaceProject => !!project).slice(0, 2).map(project => project.path);
  } catch (cause) { if (request === loadVersion) error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { if (request === loadVersion) loading.value = false; }
}
let loadVersion = 0;
let organizationReadVersion = 0;
watch(() => props.workspaceId, () => { projects.value = []; organization.value = emptyOrganization(); truncated.value = false; void load(); }, { immediate: true });
let unbindOrganization: (() => void) | undefined;
onMounted(() => {
  unbindOrganization = window.zen?.workspaceManagement?.onProjectOrganizationChange?.(id => {
    if (id === props.workspaceId) void reloadOrganization();
  });
});
onUnmounted(() => unbindOrganization?.());
async function reloadOrganization() {
  const workspaceId = props.workspaceId;
  const request = ++organizationReadVersion;
  try { const latest = await api().projectOrganization(workspaceId); if (request === organizationReadVersion && workspaceId === props.workspaceId) organization.value = latest; }
  catch (cause) { if (workspaceId === props.workspaceId) error.value = cause instanceof Error ? cause.message : String(cause); }
}
async function saveOrganization(change: (draft: WorkspaceProjectOrganization) => void): Promise<boolean> {
  if (savingOrganization.value) return false;
  const workspaceId = props.workspaceId;
  savingOrganization.value = true; error.value = "";
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (workspaceId !== props.workspaceId) return false;
      // contextBridge cannot clone Vue proxies. Keep the IPC payload plain.
      const draft: WorkspaceProjectOrganization = JSON.parse(JSON.stringify(organization.value));
      change(draft);
      const result = await api().saveProjectOrganization(workspaceId, draft);
      if (workspaceId !== props.workspaceId) return false;
      if (result.ok) { ++organizationReadVersion; organization.value = result.value; return true; }
      if (result.code !== "conflict" || attempt === 1) { error.value = result.error; return false; }
      await reloadOrganization();
    }
    return false;
  } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); return false; }
  finally { savingOrganization.value = false; }
}
async function createGroup() {
  const name = newGroupName.value.trim();
  if (!name) { error.value = "请输入分组名称"; return; }
  const id = `group-${crypto.randomUUID()}`;
  if (await saveOrganization(draft => draft.groups.push({ id, name, projectPaths: [], pinned: false, collapsed: false }))) {
    newGroupName.value = ""; creatingGroup.value = false;
  }
}
async function renameGroup(group: WorkspaceProjectGroup) {
  const name = editingGroupName.value.trim();
  if (!name) { error.value = "请输入分组名称"; return; }
  if (await saveOrganization(draft => { const target = draft.groups.find(item => item.id === group.id); if (target) target.name = name; })) editingGroupId.value = "";
}
async function toggleGroup(group: WorkspaceProjectGroup) {
  const collapsed = !isGroupCollapsed(group);
  await saveOrganization(draft => { const target = draft.groups.find(item => item.id === group.id); if (target) { target.collapsed = collapsed; target.collapseSetByUser = true; } });
}
async function toggleGroupProject(group: WorkspaceProjectGroup, path: string) {
  const included = !group.projectPaths.includes(path);
  await saveOrganization(draft => {
    const target = draft.groups.find(item => item.id === group.id);
    if (!target) return;
    target.projectPaths = included ? [...new Set([...target.projectPaths, path])] : target.projectPaths.filter(item => item !== path);
  });
}
async function toggleGroupPin(group: WorkspaceProjectGroup) {
  const pinned = !group.pinned;
  await saveOrganization(draft => { const target = draft.groups.find(item => item.id === group.id); if (target) target.pinned = pinned; });
}
async function toggleProjectPin(project: WorkspaceProject) {
  const path = project.relativePath;
  const pinned = !organization.value.pinnedProjectPaths.includes(path);
  await saveOrganization(draft => { draft.pinnedProjectPaths = pinned ? [...new Set([...draft.pinnedProjectPaths, path])] : draft.pinnedProjectPaths.filter(item => item !== path); });
}
async function toggleOther() {
  const collapsed = !organization.value.otherCollapsed;
  await saveOrganization(draft => { draft.otherCollapsed = collapsed; });
}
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
    <div class="catalog-heading"><div><h3>工作区项目</h3><p class="meta">按开发场景分组 · 同一个项目可加入多个组，服务实例在工作区内共享</p></div><Button variant="ghost" size="icon-xs" aria-label="重新扫描项目" :disabled="loading" @click="load"><RefreshCw class="size-3.5" /></Button></div>
    <p v-if="loading" class="meta" role="status">正在扫描项目…</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="truncated" class="error" role="alert">已扫描 {{ scannedDirectories }} 个目录，仍有目录未扫描。请缩小工作区或拆分为多个工作区后刷新。</p>
    <p v-if="!loading && !projects.length" class="meta">未识别到项目。可安装检测插件来识别新的框架。</p>
    <section class="running-services" aria-label="运行中的服务">
      <h4>运行中 <span class="meta">{{ runningInstances.length }}</span></h4>
      <p v-if="!runningInstances.length" class="meta">当前没有运行中的服务</p>
      <div v-for="instance in runningInstances" :key="instance.id" class="running-instance">
        <span class="running-dot" :class="{ 'running-dot-ready': instance.status === 'ready', 'running-dot-error': ['unhealthy', 'cleanup-unconfirmed', 'unknown'].includes(instance.status) }" aria-hidden="true" />
        <span class="running-name"><strong>{{ runningProjectName(instance.cwd) }}</strong><span class="meta">{{ instance.name }}</span></span>
        <Tag size="compact" variant="outline" class="running-status">{{ runningStatus(instance.status) }}</Tag>
        <Tag v-for="port in instance.ports" :key="port" size="compact" variant="outline" class="port-tag">:{{ port }}</Tag>
      </div>
    </section>
    <div class="catalog-heading group-heading"><h4>开发场景</h4><Button variant="outline" size="xs" :disabled="savingOrganization" @click="creatingGroup = !creatingGroup"><Plus class="size-3.5" aria-hidden="true" />新建分组</Button></div>
    <div v-if="creatingGroup" class="group-form"><input v-model="newGroupName" maxlength="80" placeholder="例如 Console + Auth" aria-label="新分组名称" @keydown.enter="createGroup" /><Button size="xs" :disabled="savingOrganization" @click="createGroup">创建</Button><Button size="xs" variant="ghost" @click="creatingGroup = false">取消</Button></div>
    <section v-for="section in catalogSections" :key="section.id" class="project-section" :aria-label="section.name">
      <div class="section-heading">
        <Button variant="ghost" size="sm" class="section-toggle" :aria-expanded="!section.collapsed" :aria-label="`${section.collapsed ? '展开' : '折叠'} ${section.name}`" @click="section.group ? toggleGroup(section.group) : toggleOther()"><ChevronRight v-if="section.collapsed" class="size-3.5" aria-hidden="true" /><ChevronDown v-else class="size-3.5" aria-hidden="true" /><strong>{{ section.name }}</strong><span class="meta">{{ section.projects.length }}</span></Button>
        <template v-if="section.group">
          <Button variant="ghost" size="icon-xs" :aria-label="`${section.group.pinned ? '取消置顶' : '置顶'}分组 ${section.name}`" :title="section.group.pinned ? '取消置顶' : '置顶分组'" :disabled="savingOrganization" @click="toggleGroupPin(section.group)"><Star class="size-3.5" :class="{ pinned: section.group.pinned }" aria-hidden="true" /></Button>
          <Button variant="ghost" size="xs" :aria-expanded="managingGroupId === section.id" @click="managingGroupId = managingGroupId === section.id ? '' : section.id">管理项目</Button>
          <Button variant="ghost" size="xs" @click="editingGroupId = section.id; editingGroupName = section.name">重命名</Button>
          <Button variant="ghost" size="icon-xs" :aria-label="`删除分组 ${section.name}`" :disabled="savingOrganization" @click="saveOrganization(draft => { draft.groups = draft.groups.filter(item => item.id !== section.group?.id); })"><Trash2 class="size-3.5" aria-hidden="true" /></Button>
        </template>
      </div>
      <div v-if="section.group && editingGroupId === section.id" class="group-form"><input v-model="editingGroupName" maxlength="80" :aria-label="`重命名 ${section.name}`" @keydown.enter="renameGroup(section.group)" /><Button size="xs" :disabled="savingOrganization" @click="renameGroup(section.group)">保存</Button><Button size="xs" variant="ghost" @click="editingGroupId = ''">取消</Button></div>
      <div v-if="section.group && managingGroupId === section.id" class="group-members" :aria-label="`${section.name} 的项目`"><label v-for="project in projects" :key="project.relativePath"><input type="checkbox" :checked="section.group.projectPaths.includes(project.relativePath)" :disabled="savingOrganization" @change="toggleGroupProject(section.group, project.relativePath)" /><span>{{ project.name }}</span><span class="meta mono">{{ project.relativePath }}</span></label><p v-if="!projects.length" class="meta">暂无可加入的项目</p></div>
      <p v-if="!section.collapsed && !section.projects.length" class="meta group-empty">{{ section.group ? '该分组暂无项目，点击“管理项目”添加。' : '所有项目已加入分组。' }}</p>
      <div v-if="!section.collapsed" class="section-projects">
    <article v-for="project in section.projects" :key="project.path" class="project" :class="{ 'project-active': projectPorts(project).length }">
      <Button variant="ghost" class="project-toggle" :aria-expanded="expandedProjects.includes(project.path)" :aria-label="`${expandedProjects.includes(project.path) ? '折叠' : '展开'} ${project.name}`" @click="toggleProject(project.path)">
        <ChevronDown v-if="expandedProjects.includes(project.path)" class="project-chevron" aria-hidden="true" /><ChevronRight v-else class="project-chevron" aria-hidden="true" />
        <span class="project-icon" :title="`${project.language} · ${project.framework}`"><img v-if="imageOf(project.icon)" :src="imageOf(project.icon)" alt="" class="size-4" /><component :is="iconOf(project.icon)" v-else class="size-4" aria-hidden="true" /><span v-if="['TypeScript', 'JavaScript', 'Python'].includes(project.language)" class="project-language" :class="{ 'project-language-js': project.language === 'JavaScript' }">{{ project.language === 'TypeScript' ? 'TS' : project.language === 'JavaScript' ? 'JS' : 'PY' }}</span></span>
        <span class="project-heading"><strong>{{ project.name }}</strong><span class="meta mono path">{{ project.relativePath }}</span></span>
        <span class="project-ports"><Tag v-for="port in projectPorts(project)" :key="port" size="compact" variant="outline" class="port-tag"><template #icon><span class="port-dot" /></template>:{{ port }}</Tag><span v-if="!projectPorts(project).length" class="status-pill">{{ project.commands.length ? '未启动' : '无启动脚本' }}</span></span>
      </Button>
      <Button variant="ghost" size="icon-xs" class="project-pin" :aria-label="`${organization.pinnedProjectPaths.includes(project.relativePath) ? '取消置顶' : '置顶'}项目 ${project.name}`" :disabled="savingOrganization" @click="toggleProjectPin(project)"><Star class="size-3.5" :class="{ pinned: organization.pinnedProjectPaths.includes(project.relativePath) }" aria-hidden="true" /></Button>
      <div v-if="expandedProjects.includes(project.path)" class="project-body">
        <div v-for="command in visibleCommands(project)" :key="command.command" class="script" :class="{ 'script-active': instancesForCommand(project, command).length }">
          <div class="script-label"><Tag size="compact" variant="outline" class="command-tag">{{ command.name }}</Tag><span class="meta mono script-body" :title="command.script || command.command">{{ command.command || '手动添加启动命令' }}<span v-if="command.script"> · {{ command.script }}</span></span></div>
          <input v-if="!instanceFor(project, command) && canEditPort(project, command)" v-model="portEdits[portKey(project, command)]" class="port-input" type="number" min="1" max="65535" :placeholder="command.port ? String(command.port) : '端口'" :aria-label="`${project.name} ${command.name} 监听端口`" />
          <Tag v-for="instance in instancesForCommand(project, command)" :key="instance.id" size="compact" variant="outline" class="instance-tag" removable :disabled="working || !sessionId || services.protectedByOther(instance, sessionId)" :remove-label="`停止 ${project.name} ${command.name} ${instance.ports.join(', ')}`" @remove="stopTarget = instance">{{ instance.ports.length ? instance.ports.map(port => `:${port}`).join(', ') : '运行中' }}</Tag>
          <Button v-if="instanceFor(project, command)" variant="outline" size="xs" class="script-start" :disabled="working || !sessionId || !command.command" @click="launch(project, command, 'new-port')">+ 启动实例</Button>
          <Button v-else variant="outline" size="xs" :class="{ 'script-start': canEditPort(project, command) }" :disabled="working || !sessionId || !command.command" :title="!command.command ? '脚本名含命令行特殊字符，请在服务配置中手动添加' : undefined" @click="launch(project, command)">{{ canEditPort(project, command) ? '启动' : '运行' }}</Button>
        </div>
        <Button v-if="hiddenCommands(project).length" variant="ghost" size="xs" class="more-scripts" :aria-expanded="expandedScripts.includes(project.path)" @click="toggleScripts(project.path)">{{ expandedScripts.includes(project.path) ? '收起其他脚本' : `展开其余 ${hiddenCommands(project).length} 个构建与检查脚本 (${hiddenCommands(project).slice(0, 3).map(command => command.name).join(', ')}${hiddenCommands(project).length > 3 ? '…' : ''})` }}<ChevronDown class="size-3" aria-hidden="true" /></Button>
        <p v-if="!project.commands.length" class="meta project-empty">未识别到可启动的脚本</p>
      </div>
    </article>
      </div>
    </section>
    <div v-if="conflict" class="conflict" role="alert"><strong>{{ conflict.project.name }} · {{ conflict.command.name }}</strong><p>{{ conflict.result.error }}</p><p class="meta">当前端口 {{ conflict.result.ports?.join(", ") || "未检测" }}，其他会话 {{ conflict.result.consumers?.length || 0 }} 个</p><div class="actions"><Button size="xs" :disabled="working" @click="launch(conflict.project, conflict.command, 'reuse')">复用现有服务</Button><Button variant="outline" size="xs" :disabled="working" @click="launch(conflict.project, conflict.command, 'new-port')">新端口启动</Button><Button variant="ghost" size="xs" @click="conflict = null">取消</Button></div></div>
    <div v-if="trust" class="conflict" role="alert"><strong>确认服务源码访问方式</strong><p>{{ trust.message }}</p><p class="meta">“只读共享”允许其他会话复用此进程，并不会隔离或阻止程序写文件。只有你检查过命令及启动代码、确认不会修改源码时才选择。可在下方停止实例并删除服务定义以撤销。</p><label class="meta">监听端口 <input v-model="trustPort" type="number" min="1" max="65535" placeholder="共享时必填" /></label><div class="actions"><Button variant="outline" size="xs" :disabled="working" @click="launch(trust.project, trust.command, trust.choice, 'conservative')">保守启动（不共享）</Button><Button size="xs" :disabled="working || !/^\d+$/.test(trustPort) || Number(trustPort) < 1 || Number(trustPort) > 65535" @click="launch(trust.project, trust.command, trust.choice, 'confirmed-read-only')">已检查，允许只读共享</Button><Button variant="ghost" size="xs" @click="trust = null">取消</Button></div></div>
    <div class="plugins"><div class="catalog-heading"><Button variant="ghost" size="sm" :aria-expanded="pluginsOpen" @click="pluginsOpen = !pluginsOpen"><ChevronDown v-if="pluginsOpen" class="size-3.5" /><ChevronRight v-else class="size-3.5" />项目检测插件 · {{ plugins.length }}</Button><Button v-if="pluginsOpen" variant="outline" size="xs" @click="creating = !creating">{{ creating ? "取消" : "创建插件" }}</Button></div><p v-if="pluginsOpen" class="meta">声明标记文件、依赖名和命令。插件清单保存在用户目录，不执行插件代码。</p>
      <div v-if="pluginsOpen && creating" class="plugin-form"><input v-model="manifest.id" placeholder="插件 ID，如 my-framework" aria-label="插件 ID" /><input v-model="manifest.name" placeholder="名称" aria-label="插件名称" /><input v-model="manifest.language" placeholder="语言" aria-label="语言" /><input v-model="manifest.framework" placeholder="框架" aria-label="框架" /><select v-model="manifest.icon" aria-label="图标"><option v-for="icon in ['code','node','vue','nuxt','java','spring','python']" :key="icon" :value="icon">{{ icon }}</option></select><input v-model="manifest.markers" placeholder="标记文件，逗号分隔，如 pyproject.toml" aria-label="标记文件" /><input v-model="manifest.dependencies" placeholder="依赖名，逗号分隔，可选" aria-label="依赖名" /><textarea v-model="manifest.commands" rows="3" placeholder="每行：名称:端口=命令（端口可选）" aria-label="启动命令" /><Button size="xs" :disabled="working" @click="install">安装插件</Button></div>
      <div v-for="plugin in (pluginsOpen ? plugins : [])" :key="plugin.id" class="plugin-row"><span>{{ plugin.name }}</span><span class="meta">{{ plugin.markers.join(", ") }}</span><Button v-if="!plugin.builtin" variant="ghost" size="xs" :disabled="working" @click="remove(plugin)">删除</Button></div>
    </div>
    <div v-if="stopTarget" class="conflict" role="alert"><strong>停止共享服务？</strong><p>停止 {{ stopTarget.name }} 将影响当前所有会话消费者（{{ stopTarget.consumers.filter(id => !id.startsWith('keepalive:')).length }} 个）。</p><div class="actions"><Button variant="destructive" size="xs" :disabled="services.pending" @click="async () => { if (stopTarget && await services.stop(stopTarget.id, sessionId)) stopTarget = null; }">确认停止</Button><Button variant="ghost" size="xs" @click="stopTarget = null">取消</Button></div></div>
  </section>
</template>

<style scoped>
.catalog { padding:16px 0; border-bottom:1px solid var(--color-line-soft); }
.catalog-heading,.actions,.plugin-row { display:flex; align-items:center; gap:8px; min-width:0; }
.catalog-heading { justify-content:space-between; margin-bottom:14px; }
.catalog-heading h3 { font-size:13px; font-weight:600; color:var(--color-txt-strong); }
h3,p { margin:0; }
.meta { color:var(--color-mut); font-size:11px; line-height:1.6; }
.mono { font-family:var(--font-mono); }
.path { overflow-wrap:anywhere; }
.error { color:var(--color-err); font-size:12px; }
.running-services { padding:10px 12px; border:1px solid var(--color-line-soft); border-radius:var(--radius-lg); background:var(--color-sunken); }
h4 { margin:0; color:var(--color-txt-strong); font-size:12px; font-weight:600; }
.running-services > p { margin-top:8px; }
.running-instance { display:flex; align-items:center; gap:8px; min-width:0; padding:7px 0; border-top:1px solid var(--color-line-soft); }
.running-instance:first-of-type { margin-top:8px; }
.running-dot { flex:none; width:6px; height:6px; border-radius:50%; background:var(--color-mut); }
.running-dot-ready { background:var(--color-ok); }
.running-dot-error { background:var(--color-err); }
.running-name { display:flex; flex:1; align-items:baseline; flex-wrap:wrap; gap:4px 8px; min-width:0; font-size:11px; }
.running-name strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.running-status { color:var(--color-dim); }
.group-heading { margin:16px 0 4px; }
.section-heading { display:flex; align-items:center; gap:3px; min-width:0; }
.section-toggle { flex:1; min-width:0; justify-content:flex-start; gap:6px; color:var(--color-txt-strong); }
.section-toggle strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.project-section { margin-top:6px; padding:4px 6px 8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-lg); background:color-mix(in srgb,var(--color-sunken) 18%,var(--color-panel)); }
.group-form { display:flex; flex-wrap:wrap; gap:6px; padding:8px 6px; }
.group-form input { flex:1; min-width:100px; padding:5px 8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); color:var(--color-txt); font-size:12px; }
.group-members { display:grid; gap:2px; max-height:220px; overflow:auto; padding:6px; }
.group-members label { display:flex; align-items:center; gap:8px; min-width:0; padding:5px 6px; border-radius:var(--radius-sm); color:var(--color-txt); font-size:11px; }
.group-members label:hover { background:var(--color-chip-bg); }
.group-members label .meta { margin-left:auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.group-empty { padding:10px 8px 4px; }
.pinned { fill:var(--agent-approval); color:var(--agent-approval); }
.project { position:relative; margin-top:8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-lg); background:color-mix(in srgb,var(--color-sunken) 22%,var(--color-panel)); overflow:hidden; }
.project-active { border-color:color-mix(in srgb,var(--color-ok) 35%,var(--color-line-soft)); background:color-mix(in srgb,var(--color-ok) 3%,var(--color-panel)); }
.project-toggle { display:flex; align-items:center; justify-content:flex-start; gap:10px; width:100%; height:auto; min-height:54px; padding:11px 36px 11px 12px; text-align:left; border-radius:0; }
.project-pin { position:absolute; right:7px; top:14px; }
.project-chevron { flex:none; width:14px; height:14px; color:var(--color-dim); }
.project-icon { position:relative; display:inline-flex; flex:none; align-items:center; justify-content:center; width:30px; height:30px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-panel); color:var(--color-ok); }
.project-active .project-icon { border-color:color-mix(in srgb,var(--color-ok) 42%,var(--color-line-soft)); box-shadow:0 0 6px color-mix(in srgb,var(--color-ok) 15%,transparent); }
.project-language { position:absolute; right:-2px; bottom:-3px; padding:0 2px; border-radius:2px; background:var(--color-blue); color:var(--color-panel); font:700 7px/10px var(--font-sans); }
.project-language-js { background:var(--agent-approval); }
.project-heading { display:flex; flex:1; flex-direction:column; min-width:0; line-height:1.25; }
.project-heading strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-txt-strong); font-size:12px; font-weight:600; }
.project-heading .path { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-dim); }
.project-ports { display:flex; flex:none; flex-wrap:wrap; justify-content:flex-end; gap:4px; max-width:50%; }
.port-tag { color:var(--color-ok); border-color:color-mix(in srgb,var(--color-ok) 32%,var(--color-line-soft)); background:color-mix(in srgb,var(--color-ok) 9%,transparent); font-family:var(--font-mono); }
.status-pill { padding:3px 8px; border-radius:999px; background:var(--color-chip-bg); color:var(--color-dim); font-size:11px; line-height:16px; }
.port-dot { display:block; width:5px; height:5px; border-radius:50%; background:currentColor; box-shadow:0 0 6px currentColor; }
.project-body { padding:11px 12px 12px; border-top:1px solid var(--color-line-soft); }
.script { display:flex; align-items:center; flex-wrap:wrap; gap:6px; min-width:0; min-height:38px; padding:8px 11px; margin-top:6px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-panel); }
.script:first-child { margin-top:0; }
.script-active { border-color:color-mix(in srgb,var(--color-ok) 26%,var(--color-line-soft)); background:color-mix(in srgb,var(--color-ok) 4%,var(--color-panel)); }
.script-label { display:flex; flex:1 1 150px; align-items:center; gap:6px; min-width:0; }
.command-tag { flex:none; font-family:var(--font-mono); font-weight:600; }
.script-active .command-tag { border-color:color-mix(in srgb,var(--color-ok) 32%,var(--color-line-soft)); background:color-mix(in srgb,var(--color-ok) 9%,transparent); color:var(--color-ok); }
.script-body { display:block; min-width:0; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.instance-tag { border-color:color-mix(in srgb,var(--accent-preview-cyan) 35%,var(--color-line-soft)); background:color-mix(in srgb,var(--accent-preview-cyan) 10%,transparent); color:var(--accent-preview-cyan); font-family:var(--font-mono); }
.script-start { border-color:color-mix(in srgb,var(--color-ok) 34%,var(--color-line-soft)); background:color-mix(in srgb,var(--color-ok) 11%,transparent); color:var(--color-ok); }
.more-scripts { max-width:100%; margin-top:7px; padding-inline:4px; color:var(--color-dim); font-size:11px; }
.project-empty { padding:8px; }
.port-input,.conflict input { width:72px; min-width:0; padding:4px 6px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); color:var(--color-txt); font-size:11px; }
.conflict { margin:12px 0; padding:12px; border:1px solid var(--color-line-soft); border-radius:var(--radius-md); background:var(--color-sunken); font-size:12px; }
.actions { margin-top:8px; flex-wrap:wrap; }
.plugins { padding-top:16px; }
.plugins .catalog-heading { margin-bottom:6px; }
.plugin-form { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; padding:10px 0; }
.plugin-form input,.plugin-form select,.plugin-form textarea { min-width:0; padding:6px 8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); color:var(--color-txt); font:12px/1.4 inherit; }
.plugin-form textarea { grid-column:1/-1; }
.plugin-row { padding:5px 0; font-size:11px; }
.plugin-row .meta { flex:1; overflow-wrap:anywhere; }
@media(max-width:430px) { .project-toggle { flex-wrap:wrap; } .project-ports { flex-basis:100%; max-width:none; margin-left:54px; justify-content:flex-start; } }
</style>
