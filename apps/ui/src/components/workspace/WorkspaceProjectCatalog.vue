<script setup lang="ts">
import { ChevronDown, ChevronRight, Coffee, Code2, Leaf, Plus, Search, Star, Trash2 } from "@lucide/vue";
import { IconBrandNuxt } from "@tabler/icons-vue";
import type { ManagedServiceInstance, WorkspaceLocalService, WorkspaceProjectLaunchRequest, WorkspaceProject, WorkspaceProjectGroup, WorkspaceProjectOrganization, WorkspaceProjectPlugin, WorkspaceProjectLaunchResult } from "@vela/shared";
import { useDocumentVisibility, useIntervalFn } from "@vueuse/core";
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from "vue";
import nodeIcon from "@/assets/charmed-icons/icons/node.svg?url";
import pythonIcon from "@/assets/charmed-icons/icons/python.svg?url";
import vueIcon from "@/assets/charmed-icons/icons/vue.svg?url";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { matchesProjectCommand, projectCommandOnPort } from "@vela/shared";
import { serviceCanStop, visibleLocalServices } from "@/lib/managed-services";
import { workspaceErrorMessage, workspaceReadError } from "@/lib/workspace-errors";
import { Tag } from "@/components/ui/tag";
import { i18n } from "@/locales";
import { useManagedServicesStore } from "@/stores/managed-services";

const props = defineProps<{ workspaceId: string; sessionId?: string; suspended?: boolean }>();
const emit = defineEmits<{ stop: [instance: ManagedServiceInstance]; inspect: [instanceId: string]; "directory-error": [message: string] }>();
const { t } = i18n.global;
const services = useManagedServicesStore();
const projects = ref<WorkspaceProject[]>([]);
const projectQuery = ref("");
const search = computed(() => projectQuery.value.trim().toLowerCase());
// A temporary filter must not overwrite the shared, persisted group layout.
const foldedMatches = ref(new Set<string>());
watch(search, () => foldedMatches.value.clear());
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
type ProjectCommand = WorkspaceProject["commands"][number];
type LaunchChoice = WorkspaceProjectLaunchRequest["choice"];
type RuntimePolicy = WorkspaceProjectLaunchRequest["runtimePolicy"];
const review = ref<{
  project: WorkspaceProject;
  command: ProjectCommand;
  choice?: LaunchChoice;
  runtimePolicy?: RuntimePolicy;
  result: Extract<WorkspaceProjectLaunchResult, { ok: false }>;
} | null>(null);
const portEdits = ref<Record<string, string | number>>({});
const reviewPort = computed({
  get: () => review.value ? portEdits.value[portKey(review.value.project, review.value.command)] ?? "" : "",
  set: (value: string | number) => {
    if (review.value) portEdits.value[portKey(review.value.project, review.value.command)] = value;
  },
});
const invalidReviewPort = computed(() => !!String(reviewPort.value).trim() && !validPort(reviewPort.value));
const launchError = ref<{ key: string; message: string; instanceId?: string }>();
const starting = ref("");
const busy = computed(() => working.value || services.pending);
let launchVersion = 0;
function resetLaunch() {
  launchVersion++;
  review.value = null;
  launchError.value = undefined;
  starting.value = "";
  portEdits.value = {};
}
watch(() => [props.workspaceId, props.sessionId], resetLaunch);
onUnmounted(resetLaunch);
const active = new Set(["reserved", "starting", "ready", "unhealthy", "stopping", "cleanup-unconfirmed", "unknown"]);
const instances = computed(() => services.instancesForWorkspace(props.workspaceId).filter(item => active.has(item.status)));
const listeners = shallowRef<WorkspaceLocalService[] | null>();
// Once a listener is managed, a stop must not resurrect its previous snapshot as a local service.
watch(instances, managed => {
  if (listeners.value?.length) listeners.value = visibleLocalServices(listeners.value, managed);
});
const projectPaths = computed(() => new Set(projects.value.map(project => project.path)));
const localServices = computed(() => (listeners.value ?? []).filter(item => projectPaths.value.has(item.projectPath)));
const localCount = computed(() => listeners.value == null ? null : localServices.value.length);
defineExpose({ load, localCount, projectPaths });

// Keep different states separate: a reserved or unhealthy port is not a live listener.
type ProjectState = ManagedServiceInstance["status"] | "local";
const states = computed(() => {
  const result = new Map<string, Map<ProjectState, Set<number>>>();
  function record(path: string, state: ProjectState, ports: number[]) {
    const group = result.get(path) ?? new Map<ProjectState, Set<number>>();
    result.set(path, group);
    group.set(state, new Set([...(group.get(state) ?? []), ...ports]));
  }
  for (const item of instances.value) record(item.cwd, item.status, item.ports);
  for (const item of localServices.value) record(item.projectPath, "local", item.ports);
  return result;
});
function running(project: WorkspaceProject) {
  const group = states.value.get(project.path);
  return !!(group?.has("ready") || group?.has("local"));
}
function stateLabel(status: ProjectState) {
  if (status === "local") return t("workspaceManagement.localRunning");
  if (status === "ready") return t("workspaceManagement.serviceRunning");
  return runningStatus(status);
}
function projectDescription(project: WorkspaceProject) {
  const group = states.value.get(project.path);
  return group ? [...group].map(([state, ports]) => [stateLabel(state), ...ports].join(" ")).join(", ") : projectStatus(project);
}
// Stopping the last service must not collapse its group while the user is reviewing its logs.
const revealed = ref(new Set<string>());
watch(states, snapshot => {
  for (const path of snapshot.keys()) revealed.value.add(path);
});
const groupedPaths = computed(() => new Set(organization.value.groups.flatMap(group => group.projectPaths)));
const orderedGroups = computed(() => [...organization.value.groups].sort((a, b) => Number(b.pinned) - Number(a.pinned)));
const otherProjects = computed(() => sortedProjects(projects.value.filter(project => !groupedPaths.value.has(project.relativePath))));
function matchesProject(project: WorkspaceProject, query: string) {
  if (project.name.toLowerCase().includes(query) || project.relativePath.toLowerCase().includes(query)) return true;
  if (!/^:?\d+$/.test(query)) return false;
  const ports = [...(states.value.get(project.path)?.values() ?? [])].flatMap(ports => [...ports]);
  return ports.some(port => `:${port}`.includes(query)) ||
    project.commands.some(command => command.port !== undefined && `:${command.port}`.includes(query));
}
const catalogSections = computed(() => [...orderedGroups.value, null].map(group => {
  const id = group?.id ?? "other";
  const name = group?.name ?? t("workspaceManagement.otherProjects");
  const all = group ? sortedProjects(projects.value.filter(project => group.projectPaths.includes(project.relativePath))) : otherProjects.value;
  const items = !search.value || name.toLowerCase().includes(search.value) ? all : all.filter(item => matchesProject(item, search.value));
  const collapsed = group ? group.collapsed : organization.value.otherCollapsed;
  const manual = group ? group.collapseSetByUser : organization.value.otherCollapseSetByUser;
  return {
    id, name, group, projects: items,
    runningCount: items.filter(running).length,
    collapsed: search.value ? foldedMatches.value.has(id) : collapsed && (manual === true || !items.some(item => revealed.value.has(item.path))),
  };
}).filter(section => !search.value || section.projects.length));
function sortedProjects(items: WorkspaceProject[]) {
  const pinned = new Set(organization.value.pinnedProjectPaths);
  return [...items].sort((a, b) => Number(pinned.has(b.relativePath)) - Number(pinned.has(a.relativePath))
    || Number(states.value.has(b.path)) - Number(states.value.has(a.path))
    || a.relativePath.localeCompare(b.relativePath));
}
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
  return instances.value.filter(item => matchesProjectCommand(project, command, item));
}
function instanceFor(project: WorkspaceProject, command: WorkspaceProject["commands"][number]) { return instancesForCommand(project, command)[0]; }
function projectInstances(project: WorkspaceProject) { return instances.value.filter(item => item.cwd === project.path); }
function localFor(project: WorkspaceProject, command?: ProjectCommand) {
  return localServices.value.filter(item => item.projectPath === project.path && (!command || !!item.command && item.command === command.command));
}
function projectStatus(project: WorkspaceProject) {
  if (listeners.value === undefined) return t("workspaceManagement.localChecking");
  if (listeners.value === null) return t("workspaceManagement.localUnknown");
  return t(project.commands.length ? "workspaceManagement.serviceNotRunning" : "workspaceManagement.serviceNoScripts");
}
function supportsNewPort(project: WorkspaceProject, command: ProjectCommand) {
  const configured = Number(portEdits.value[portKey(project, command)]) || command.port || instanceFor(project, command)?.ports[0];
  return !!configured && configured < 65535 && projectCommandOnPort(project, command, configured) !== null;
}
function canJoin(project: WorkspaceProject, command: ProjectCommand) {
  const running = instanceFor(project, command);
  return running && running.status === "ready" && !!props.sessionId && !running.consumers.includes(props.sessionId);
}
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
function api() { if (!window.vela?.workspaceManagement) throw new Error(t("workspaceManagement.unavailable")); return window.vela.workspaceManagement; }
function directoryError(cause: unknown) {
  const issue = workspaceReadError(cause);
  if (issue !== "missing" && issue !== "denied") return false;
  emit("directory-error", cause instanceof Error ? cause.message : String(cause));
  return true;
}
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
    const activeProject = scan.projects.find(project => projectInstances(project).length);
    expandedProjects.value = retained.length ? retained : [activeProject, ...scan.projects.filter(project => project.path !== activeProject?.path)].filter((project): project is WorkspaceProject => !!project).slice(0, 2).map(project => project.path);
  } catch (cause) {
    if (request === loadVersion && !directoryError(cause)) error.value = workspaceErrorMessage(cause);
  }
  finally { if (request === loadVersion) loading.value = false; }
}
let loadVersion = 0;
let organizationReadVersion = 0;
const visibility = useDocumentVisibility();
let polling: { workspaceId: string; version: number } | undefined;
async function refreshListeners() {
  const workspaceId = props.workspaceId;
  if (!workspaceId || loading.value || props.suspended || document.hidden || polling?.workspaceId === workspaceId) return;
  const discover = window.vela?.workspaceManagement?.localServices;
  if (!discover || !projects.value.length) { listeners.value = []; return; }
  const request = { workspaceId, version: loadVersion };
  polling = request;
  const before = instances.value;
  try {
    const result = await discover(workspaceId);
    if (request.version === loadVersion) listeners.value = visibleLocalServices(result, [...before, ...instances.value]);
  } catch (cause) {
    if (request.version === loadVersion && !directoryError(cause)) listeners.value = null;
  } finally {
    if (polling === request) {
      polling = undefined;
      // A manual catalog refresh while polling needs a new snapshot for its updated recipes.
      if (request.version !== loadVersion) void refreshListeners();
    }
  }
}
watch([loading, visibility, () => props.suspended], refreshListeners);
useIntervalFn(refreshListeners, 5000);
watch(() => props.workspaceId, () => {
  projectQuery.value = "";
  listeners.value = undefined;
  projects.value = [];
  revealed.value = new Set(states.value.keys());
  organization.value = emptyOrganization();
  truncated.value = false;
  expandedProjects.value = [];
  expandedScripts.value = [];
  creatingGroup.value = false;
  editingGroupId.value = managingGroupId.value = newGroupName.value = "";
  void load();
}, { immediate: true });
let unbindOrganization: (() => void) | undefined;
onMounted(() => {
  unbindOrganization = window.vela?.workspaceManagement?.onProjectOrganizationChange?.(id => {
    if (id === props.workspaceId) void reloadOrganization();
  });
});
onUnmounted(() => { loadVersion++; polling = undefined; unbindOrganization?.(); });
async function reloadOrganization() {
  const workspaceId = props.workspaceId;
  const request = ++organizationReadVersion;
  try { const latest = await api().projectOrganization(workspaceId); if (request === organizationReadVersion && workspaceId === props.workspaceId) organization.value = latest; }
  catch (cause) { if (workspaceId === props.workspaceId && !directoryError(cause)) error.value = workspaceErrorMessage(cause); }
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
  } catch (cause) {
    if (workspaceId === props.workspaceId && !directoryError(cause)) error.value = workspaceErrorMessage(cause);
    return false;
  }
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
async function toggleGroup(group: WorkspaceProjectGroup | null, collapsed: boolean) {
  if (search.value) {
    const id = group?.id ?? "other";
    if (collapsed) foldedMatches.value.add(id);
    else foldedMatches.value.delete(id);
    return;
  }
  await saveOrganization(draft => {
    if (!group) {
      draft.otherCollapsed = collapsed;
      draft.otherCollapseSetByUser = true;
      return;
    }
    const target = draft.groups.find(item => item.id === group.id);
    if (target) { target.collapsed = collapsed; target.collapseSetByUser = true; }
  });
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
function validPort(port: string | number | undefined) {
  return /^\d{1,5}$/.test(String(port ?? "").trim()) && Number(port) > 0 && Number(port) <= 65535;
}
async function launch(project: WorkspaceProject, command: ProjectCommand, choice?: LaunchChoice, runtimePolicy?: RuntimePolicy) {
  if (busy.value || !props.sessionId || !command.command) return;
  const key = portKey(project, command);
  // Vue coerces number inputs into numbers. Always normalize before validation.
  const entered = String(portEdits.value[key] ?? "").trim();
  if (entered && !validPort(entered)) {
    launchError.value = { key, message: t("workspaceManagement.portsInvalid") };
    return;
  }
  const request = ++launchVersion;
  launchError.value = undefined;
  starting.value = key;
  review.value = null;
  const result = await services.launchProject({
    workspaceId: props.workspaceId, sessionId: props.sessionId, projectPath: project.path, command: command.command,
    ...(choice && { choice }), ...(runtimePolicy && { runtimePolicy }), ...(entered && { portOverride: Number(entered) }),
  });
  if (request !== launchVersion) return;
  starting.value = "";
  if (result.ok) {
    const status = t(result.reused ? "workspaceManagement.serviceReused" : "workspaceManagement.serviceStarted");
    toast.ok(`${project.name} · ${command.name} · ${status}`);
  } else if (result.code === "choice-required" || result.code === "trust-required") {
    if (result.code === "trust-required" && !entered && command.port) portEdits.value[key] = String(command.port);
    review.value = { project, command, choice, runtimePolicy, result };
  } else {
    launchError.value = { key, message: workspaceErrorMessage(result.error || t("workspaceManagement.actionFailed")), instanceId: result.instanceId };
  }
}
async function install() {
  if (busy.value) return;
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
  } catch (cause) { error.value = workspaceErrorMessage(cause); }
  finally { working.value = false; }
}
async function remove(plugin: WorkspaceProjectPlugin) {
  if (busy.value || plugin.builtin) return;
  working.value = true; error.value = "";
  try { const result = await api().removeProjectPlugin(plugin.id); if (!result.ok) error.value = result.error || "删除失败"; else await load(); }
  catch (cause) { error.value = workspaceErrorMessage(cause); }
  finally { working.value = false; }
}
</script>

<template>
  <section class="catalog" :aria-label="t('workspaceManagement.projects')">
    <p v-if="loading" class="meta" role="status">{{ t("workspaceManagement.scanningProjects") }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="listeners === null" class="meta" role="status">{{ t('workspaceManagement.localUnavailable') }}</p>
    <p v-if="truncated" class="error" role="alert">已扫描 {{ scannedDirectories }} 个目录，仍有目录未扫描。请缩小工作区或拆分为多个工作区后刷新。</p>
    <p v-if="!loading && !error && !projects.length" class="meta">{{ t("workspaceManagement.noProjects") }}</p>
    <div class="catalog-heading group-heading">
      <h3>{{ t("workspaceManagement.projects") }} <span class="meta tabular-nums">{{ projects.length }}</span></h3>
      <Button variant="ghost" size="xs" :aria-expanded="creatingGroup" :disabled="savingOrganization" @click="creatingGroup = !creatingGroup">
        <Plus class="size-3.5" aria-hidden="true" />{{ t("workspaceManagement.newGroup") }}
      </Button>
    </div>
    <label v-if="projects.length" class="relative mb-2 block">
      <Search class="pointer-events-none absolute top-1/2 left-2.5 z-10 size-3.5 -translate-y-1/2 text-[var(--color-dim)]" aria-hidden="true" />
      <Input v-model="projectQuery" type="search" class="h-8 rounded-[var(--radius-sm)] bg-[var(--color-sunken)] pl-8 text-[12px] md:text-[12px]"
        :placeholder="t('workspaceManagement.filterProjects')" :aria-label="t('workspaceManagement.filterProjects')"
        @keydown.esc.stop="projectQuery = ''" />
    </label>
    <p v-if="search && !catalogSections.length" role="status" class="meta py-3">{{ t("workspaceManagement.noMatchingProjects") }}</p>
    <div v-if="creatingGroup" class="group-form"><input v-model="newGroupName" maxlength="80" placeholder="例如 Console + Auth" aria-label="新分组名称" @keydown.enter="createGroup" /><Button size="xs" :disabled="savingOrganization" @click="createGroup">创建</Button><Button size="xs" variant="ghost" @click="creatingGroup = false">取消</Button></div>
    <section v-for="section in catalogSections" :key="section.id" class="project-section" :aria-label="section.name">
      <div class="section-heading">
        <Button variant="ghost" size="sm" class="section-toggle" :aria-expanded="!section.collapsed" :aria-label="`${section.collapsed ? '展开' : '折叠'} ${section.name}`" @click="toggleGroup(section.group, !section.collapsed)"><ChevronRight v-if="section.collapsed" class="size-3.5" aria-hidden="true" /><ChevronDown v-else class="size-3.5" aria-hidden="true" /><strong>{{ section.name }}</strong><span class="meta">{{ section.projects.length }}</span>
          <span v-if="section.collapsed && section.runningCount" class="section-running"><span class="port-dot" />{{ t('workspaceManagement.serviceRunning') }} {{ section.runningCount }}</span>
        </Button>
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
    <article v-for="project in section.projects" :key="project.path" class="project" :class="{ 'project-active': running(project) }">
      <Button variant="ghost" class="project-toggle" :aria-expanded="expandedProjects.includes(project.path)" :aria-label="`${expandedProjects.includes(project.path) ? '折叠' : '展开'} ${project.name}`" :aria-description="projectDescription(project)" @click="toggleProject(project.path)">
        <ChevronDown v-if="expandedProjects.includes(project.path)" class="project-chevron" aria-hidden="true" /><ChevronRight v-else class="project-chevron" aria-hidden="true" />
        <span class="project-icon" :title="`${project.language} · ${project.framework}`"><img v-if="imageOf(project.icon)" :src="imageOf(project.icon)" alt="" class="size-4" /><component :is="iconOf(project.icon)" v-else class="size-4" aria-hidden="true" /><span v-if="['TypeScript', 'JavaScript', 'Python'].includes(project.language)" class="project-language" :class="{ 'project-language-js': project.language === 'JavaScript' }">{{ project.language === 'TypeScript' ? 'TS' : project.language === 'JavaScript' ? 'JS' : 'PY' }}</span></span>
        <span class="project-heading"><strong>{{ project.name }}</strong><span class="meta mono path">{{ project.relativePath }}</span></span>
        <span class="project-ports">
          <span v-for="[status, ports] in states.get(project.path)" :key="status" class="project-state" :data-state="status"
            :title="status === 'local' ? t('workspaceManagement.localReadonly') : undefined">
            <span class="state-name"><span class="port-dot" aria-hidden="true" />{{ stateLabel(status) }}</span>
            <Tag v-for="port in ports" :key="port" size="compact" variant="outline" class="port-tag">:{{ port }}</Tag>
          </span>
          <span v-if="!states.has(project.path)" class="status-pill">{{ projectStatus(project) }}</span>
        </span>
      </Button>
      <Button variant="ghost" size="icon-xs" class="project-pin" :aria-label="`${organization.pinnedProjectPaths.includes(project.relativePath) ? '取消置顶' : '置顶'}项目 ${project.name}`" :disabled="savingOrganization" @click="toggleProjectPin(project)"><Star class="size-3.5" :class="{ pinned: organization.pinnedProjectPaths.includes(project.relativePath) }" aria-hidden="true" /></Button>
      <div v-if="expandedProjects.includes(project.path)" class="project-body">
        <div v-for="command in visibleCommands(project)" :key="command.command || command.name" class="script" :class="{ 'script-active': instancesForCommand(project, command).length || localFor(project, command).length }">
          <div class="script-label"><Tag size="compact" variant="outline" class="command-tag">{{ command.name }}</Tag><span class="meta mono script-body" :title="command.script || command.command">{{ command.command || '手动添加启动命令' }}<span v-if="command.script"> · {{ command.script }}</span></span></div>
          <Input v-if="!instanceFor(project, command) && !localFor(project, command).length && canEditPort(project, command)"
            v-model="portEdits[portKey(project, command)]" class="port-input" inputmode="numeric"
            :disabled="busy" :placeholder="command.port ? String(command.port) : t('workspaceManagement.servicePort')"
            :aria-label="`${project.name} ${command.name} ${t('workspaceManagement.servicePort')}`" />
          <Tag v-for="instance in instancesForCommand(project, command)" :key="instance.id"
            size="compact" variant="outline" class="instance-tag" :removable="serviceCanStop(instance)"
            :disabled="busy || !sessionId || services.protectedByOther(instance, sessionId)"
            :remove-label="`${t('workspaceManagement.stop')} ${project.name} ${command.name} ${instance.ports.join(', ')}`"
            @remove="emit('stop', instance)">
            {{ instance.ports.length && instance.status === 'ready' ? instance.ports.map(port => `:${port}`).join(', ') : runningStatus(instance.status) }}
          </Tag>
          <template v-if="localFor(project, command).length">
            <span class="meta" :title="t('workspaceManagement.localReadonly')">{{ t('workspaceManagement.localRunning') }}</span>
            <Tag v-for="port in localFor(project, command).flatMap(item => item.ports)" :key="port" size="compact" variant="outline" class="instance-tag">:{{ port }}</Tag>
          </template>
          <span v-if="starting === portKey(project, command)" class="meta" role="status">{{ runningStatus("starting") }}…</span>
          <template v-else-if="instanceFor(project, command)">
            <Button v-if="canJoin(project, command)" variant="outline" size="xs" :disabled="busy" @click="launch(project, command)">{{ t("workspaceManagement.serviceReuse") }}</Button>
            <Button v-if="supportsNewPort(project, command)" variant="outline" size="xs" class="script-start" :disabled="busy || !sessionId || !command.command || instanceFor(project, command)?.status !== 'ready'" @click="launch(project, command, 'new-port')">{{ t("workspaceManagement.serviceAnother") }}</Button>
          </template>
          <Button v-else-if="!localFor(project, command).length" variant="outline" size="xs" :class="{ 'script-start': canEditPort(project, command) }"
            :disabled="busy || !sessionId || !command.command" :title="!command.command ? t('workspaceManagement.serviceNoCommand') : !sessionId ? t('workspaceManagement.chooseConsumer') : undefined"
            @click="launch(project, command)">{{ t(canEditPort(project, command) ? "workspaceManagement.serviceStart" : "workspaceManagement.serviceRun") }}</Button>
          <p v-if="launchError?.key === portKey(project, command)" class="error command-error" role="alert">
            {{ launchError.message }}
            <Button v-if="launchError.instanceId && services.instancesForWorkspace(workspaceId).some(item => item.id === launchError?.instanceId)" size="xs" variant="outline" @click="emit('inspect', launchError.instanceId)">{{ t("workspaceManagement.logs") }}</Button>
          </p>
        </div>
        <Button v-if="hiddenCommands(project).length" variant="ghost" size="xs" class="more-scripts" :aria-expanded="expandedScripts.includes(project.path)" @click="toggleScripts(project.path)">{{ expandedScripts.includes(project.path) ? t("workspaceManagement.hideScripts") : t("workspaceManagement.moreScripts", { count: hiddenCommands(project).length }) }}<ChevronDown class="size-3" aria-hidden="true" /></Button>
        <p v-if="!project.commands.length && !states.has(project.path)" class="meta project-empty">未识别到可启动的脚本</p>
        <slot name="details" :path="project.path" />
      </div>
    </article>
      </div>
    </section>
    <Dialog :open="!!review" @update:open="open => { if (!open) review = null; }">
      <DialogContent v-if="review" class="launch-dialog" :show-close-button="false">
        <DialogTitle class="text-sm font-semibold">{{ review.result.code === "trust-required" ? t("workspaceManagement.serviceReview") : t("workspaceManagement.serviceReuse") }}</DialogTitle>
        <DialogDescription class="text-[var(--color-mut)] text-xs">{{ review.result.error }}</DialogDescription>
        <div class="launch-command">
          <strong>{{ review.project.name }} · {{ review.command.name }}</strong>
          <p class="mono">{{ review.command.command }}</p>
          <p v-if="review.command.script" class="meta mono">{{ review.command.script }}</p>
        </div>
        <template v-if="review.result.code === 'trust-required'">
          <p class="meta">{{ t("workspaceManagement.serviceReviewHint") }}</p>
          <label class="port-field">{{ t("workspaceManagement.servicePort") }}
            <Input v-model="reviewPort" class="port-input" inputmode="numeric" />
          </label>
          <p v-if="invalidReviewPort" class="error" role="alert">{{ t('workspaceManagement.portsInvalid') }}</p>
          <div class="actions">
            <Button variant="ghost" size="sm" @click="review = null">{{ t("workspaceManagement.cancel") }}</Button>
            <Button size="sm" :disabled="busy || invalidReviewPort" @click="launch(review.project, review.command, review.choice, 'conservative')">{{ t("workspaceManagement.servicePrivate") }}</Button>
            <Button variant="outline" size="sm" :disabled="busy || !validPort(reviewPort)" @click="launch(review.project, review.command, review.choice, 'confirmed-read-only')">{{ t("workspaceManagement.serviceShare") }}</Button>
          </div>
        </template>
        <template v-else>
          <p class="meta">{{ t("workspaceManagement.sharedConsumers", { n: review.result.consumers?.length ?? 0 }) }} <span class="mono">{{ review.result.ports?.map(port => `:${port}`).join(", ") }}</span></p>
          <div class="actions">
            <Button variant="ghost" size="sm" @click="review = null">{{ t("workspaceManagement.cancel") }}</Button>
            <Button size="sm" :disabled="busy" @click="launch(review.project, review.command, 'reuse', review.runtimePolicy)">{{ t("workspaceManagement.serviceReuse") }}</Button>
            <Button v-if="supportsNewPort(review.project, review.command)" variant="outline" size="sm" :disabled="busy" @click="launch(review.project, review.command, 'new-port', review.runtimePolicy)">{{ t("workspaceManagement.serviceNewPort") }}</Button>
          </div>
        </template>
      </DialogContent>
    </Dialog>
    <div class="plugins"><div class="catalog-heading"><Button variant="ghost" size="sm" :aria-expanded="pluginsOpen" @click="pluginsOpen = !pluginsOpen"><ChevronDown v-if="pluginsOpen" class="size-3.5" /><ChevronRight v-else class="size-3.5" />{{ t("workspaceManagement.projectPlugins") }} · {{ plugins.length }}</Button><Button v-if="pluginsOpen" variant="outline" size="xs" @click="creating = !creating">{{ creating ? "取消" : "创建插件" }}</Button></div><p v-if="pluginsOpen" class="meta">声明标记文件、依赖名和命令。插件清单保存在用户目录，不执行插件代码。</p>
      <div v-if="pluginsOpen && creating" class="plugin-form"><input v-model="manifest.id" placeholder="插件 ID，如 my-framework" aria-label="插件 ID" /><input v-model="manifest.name" placeholder="名称" aria-label="插件名称" /><input v-model="manifest.language" placeholder="语言" aria-label="语言" /><input v-model="manifest.framework" placeholder="框架" aria-label="框架" /><select v-model="manifest.icon" aria-label="图标"><option v-for="icon in ['code','node','vue','nuxt','java','spring','python']" :key="icon" :value="icon">{{ icon }}</option></select><input v-model="manifest.markers" placeholder="标记文件，逗号分隔，如 pyproject.toml" aria-label="标记文件" /><input v-model="manifest.dependencies" placeholder="依赖名，逗号分隔，可选" aria-label="依赖名" /><textarea v-model="manifest.commands" rows="3" placeholder="每行：名称:端口=命令（端口可选）" aria-label="启动命令" /><Button size="xs" :disabled="busy" @click="install">安装插件</Button></div>
      <div v-for="plugin in (pluginsOpen ? plugins : [])" :key="plugin.id" class="plugin-row"><span>{{ plugin.name }}</span><span class="meta">{{ plugin.markers.join(", ") }}</span><Button v-if="!plugin.builtin" variant="ghost" size="xs" :disabled="busy" @click="remove(plugin)">删除</Button></div>
    </div>
  </section>
</template>

<style scoped>
.catalog { container-type:inline-size; padding:16px 0; border-bottom:1px solid var(--color-line-soft); }
.catalog-heading,.actions,.plugin-row { display:flex; align-items:center; gap:8px; min-width:0; }
.catalog-heading { justify-content:space-between; margin-bottom:14px; flex-wrap:wrap; }
.catalog-heading h3 { font-size:13px; font-weight:600; color:var(--color-txt-strong); }
h3,p { margin:0; }
.meta { color:var(--color-mut); font-size:12px; line-height:1.6; }
.mono { font-family:var(--font-mono); }
.path { overflow-wrap:anywhere; }
.error { overflow-wrap:anywhere; white-space:pre-wrap; color:var(--color-err); font-size:12px; }
.command-error { flex-basis:100%; }
.group-heading { margin:0 0 6px; }
.section-heading { display:flex; flex-wrap:wrap; align-items:center; gap:3px; min-width:0; }
.section-toggle { flex:1 1 100px; min-width:0; justify-content:flex-start; gap:6px; color:var(--color-txt-strong); }
.section-toggle strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.project-section { margin-top:6px; }
.group-form { display:flex; flex-wrap:wrap; gap:6px; padding:8px 6px; }
.group-form input { flex:1; min-width:100px; padding:5px 8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); color:var(--color-txt); font-size:12px; }
.group-members { display:grid; gap:2px; max-height:220px; overflow:auto; padding:6px; }
.group-members label { display:flex; align-items:center; gap:8px; min-width:0; padding:5px 6px; border-radius:var(--radius-sm); color:var(--color-txt); font-size:11px; }
.group-members label:hover { background:var(--color-chip-bg); }
.group-members label .meta { margin-left:auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.group-empty { padding:10px 8px 4px; }
.pinned { fill:var(--agent-approval); color:var(--agent-approval); }
.section-projects:not(:empty) { margin-top:4px; border:1px solid var(--color-line); border-radius:var(--radius-md); overflow:hidden; }
.project { position:relative; background:var(--color-panel); }
.project + .project { border-top:1px solid var(--color-line); }
.project-toggle { display:flex; align-items:center; justify-content:flex-start; gap:8px; width:100%; height:auto; min-height:52px; padding:10px 34px 10px 8px; text-align:left; border-radius:0; }
.project-toggle[aria-expanded="true"] { background:var(--color-sunken); }
.project-active .project-toggle { background:color-mix(in srgb,var(--color-ok) 7%,var(--color-panel)); }
.project-active .project-toggle:hover { background:color-mix(in srgb,var(--color-ok) 12%,var(--color-panel)); }
.project-pin { position:absolute; right:6px; top:14px; }
.project-chevron { flex:none; width:14px; height:14px; color:var(--color-dim); }
.project-icon { position:relative; display:inline-flex; flex:none; align-items:center; justify-content:center; width:28px; height:28px; border:1px solid var(--color-line); border-radius:var(--radius-sm); background:var(--color-panel); color:var(--color-mut); }
.project-active .project-icon { border-color:color-mix(in srgb,var(--color-ok) 42%,var(--color-line-soft)); }
.project-language { position:absolute; right:-2px; bottom:-3px; padding:0 2px; border-radius:2px; background:var(--color-blue); color:var(--color-panel); font:700 7px/10px var(--font-sans); }
.project-language-js { background:var(--agent-approval); }
.project-heading { display:flex; flex:1; flex-direction:column; min-width:0; line-height:1.25; }
.project-heading strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-txt-strong); font-size:13px; font-weight:600; }
.project-heading .path { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-dim); }
.project-ports { display:flex; flex:none; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:4px; max-width:50%; }
.project-state,.state-name,.section-running { display:inline-flex; align-items:center; gap:5px; font-size:11px; font-weight:500; line-height:16px; }
.project-state { flex-wrap:wrap; max-width:100%; color:var(--color-dim); }
.project-state:is([data-state="local"],[data-state="ready"]),.section-running { color:var(--color-ok); }
.project-state:is([data-state="unhealthy"],[data-state="cleanup-unconfirmed"],[data-state="unknown"]) { color:var(--color-err); }
.port-tag { color:inherit; border-color:color-mix(in srgb,currentColor 30%,var(--color-line-soft)); background:color-mix(in srgb,currentColor 8%,transparent); font-family:var(--font-mono); }
.status-pill { padding:3px 8px; border-radius:999px; background:var(--color-chip-bg); color:var(--color-dim); font-size:11px; line-height:16px; }
.port-dot { display:block; flex:none; width:6px; height:6px; border-radius:50%; background:currentColor; }
.project-body { padding:2px 12px 8px; border-top:1px solid var(--color-line-soft); }
.script { display:flex; align-items:center; flex-wrap:wrap; gap:6px; min-width:0; min-height:38px; padding:8px 0; }
.script + .script { border-top:1px solid var(--color-line-soft); }
.script-label { display:flex; flex:1 1 110px; align-items:center; gap:6px; min-width:0; }
.command-tag { flex:none; max-width:55%; font-family:var(--font-mono); font-weight:600; }
.script-active .command-tag { border-color:color-mix(in srgb,var(--color-ok) 32%,var(--color-line-soft)); background:color-mix(in srgb,var(--color-ok) 9%,transparent); color:var(--color-ok); }
.script-body { display:block; min-width:0; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.instance-tag { border-color:var(--color-line); background:var(--color-sunken); color:var(--color-txt); font-family:var(--font-mono); }
.script-start { margin-left:auto; border-color:color-mix(in srgb,var(--color-accent) 24%,var(--color-line)); background:color-mix(in srgb,var(--color-accent) 8%,transparent); color:var(--color-accent); }
.more-scripts { white-space:normal; height:auto; min-height:var(--control-h-xs); text-align:left; overflow-wrap:anywhere; max-width:100%; margin-top:7px; padding-inline:4px; color:var(--color-dim); font-size:11px; }
.project-empty { padding:8px; }
.port-input { width:84px; min-width:0; height:var(--control-h-sm); padding:4px 8px; font:12px/1.5 var(--font-mono); }
.launch-dialog { gap:12px; overflow-wrap:anywhere; }
.launch-command { padding:10px; background:var(--color-sunken); border-radius:var(--radius-md); font-size:12px; }
.launch-command p { margin-top:4px; }
.port-field { display:flex; align-items:center; gap:8px; font-size:12px; }
.actions { justify-content:flex-end; flex-wrap:wrap; }
.actions :deep(button) { height:auto; min-height:var(--control-h-sm); max-width:100%; white-space:normal; overflow-wrap:anywhere; }
.plugins { padding-top:16px; }
.plugins .catalog-heading { margin-bottom:6px; }
.plugin-form { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; padding:10px 0; }
.plugin-form input,.plugin-form select,.plugin-form textarea { min-width:0; padding:6px 8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); color:var(--color-txt); font:12px/1.4 inherit; }
.plugin-form textarea { grid-column:1/-1; }
.plugin-row { padding:5px 0; font-size:11px; }
.plugin-row .meta { flex:1; overflow-wrap:anywhere; }
@container (max-width:380px) {
  .project-toggle { flex-wrap:wrap; row-gap:4px; }
  .project-ports { flex-basis:100%; max-width:calc(100% - 58px); margin-left:58px; justify-content:flex-start; }
  .project-state { flex-wrap:wrap; }
  .status-pill { padding:0; background:transparent; }
}
@container (max-width:260px) {
  .project-icon { display:none; }
  .project-ports { max-width:calc(100% - 22px); margin-left:22px; }
  .plugin-form { grid-template-columns:minmax(0,1fr); }
}
@container (max-width:355px) {
  .script:has(.port-input, .instance-tag) .script-label { flex-basis:100%; }
  .script .port-input { flex:1; max-width:132px; }
}
</style>
