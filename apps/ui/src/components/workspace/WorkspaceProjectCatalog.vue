<script setup lang="ts">
import { Disclosure } from "@/components/ui/collapsible";
import { FieldSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { GitBranch, ChevronDown, ChevronRight, Coffee, Code2, FolderGit2, Leaf, Play, Plus, Star, Trash2 } from "@lucide/vue";
import { IconBrandNuxt } from "@tabler/icons-vue";
import type { WorkspaceServiceCheckout, ManagedServiceInstance, WorkspaceLocalService, WorkspaceProjectLaunchRequest, WorkspaceProject, WorkspaceProjectGroup, WorkspaceProjectOrganization, WorkspaceProjectPlugin } from "@vela/shared";
import { createReusableTemplate, useDocumentVisibility, useIntervalFn } from "@vueuse/core";
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from "vue";
import nodeIcon from "@/assets/charmed-icons/icons/node.svg?url";
import pythonIcon from "@/assets/charmed-icons/icons/python.svg?url";
import vueIcon from "@/assets/charmed-icons/icons/vue.svg?url";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { matchesProjectCommand, projectCommandOnPort } from "@vela/shared";
import { serviceCanStop, visibleLocalServices, visibleManagedServiceInstances } from "@/lib/managed-services";
import { workspaceErrorMessage, workspaceReadError } from "@/lib/workspace-errors";
import { Tag } from "@/components/ui/tag";
import { i18n } from "@/locales";
import { serviceCheckouts, type ServiceState as ProjectState } from "./service-checkouts";
import WorkspaceProjectTree from "./WorkspaceProjectTree.vue";
import GroupProjectPicker from "./GroupProjectPicker.vue";
import ServiceInstanceControls from "./ServiceInstanceControls.vue";
import LocalServiceLogs from "./LocalServiceLogs.vue";
import { directoryProject, projectTree, type CatalogProject, type ProjectBranch } from "./project-tree";
import { useManagedServicesStore } from "@/stores/managed-services";

const props = defineProps<{ workspaceId: string; suspended?: boolean; workspaceRoot?: string }>();
const emit = defineEmits<{ control: [action: "restart" | "stop" | "acknowledge", instance: ManagedServiceInstance]; "directory-error": [message: string] }>();
const [DefineInstance, Instance] = createReusableTemplate<{ item: ManagedServiceInstance }>({ inheritAttrs: false });
const [DefineScripts, ProjectScripts] = createReusableTemplate<{ project: CatalogProject }>({ inheritAttrs: false });
const { t } = i18n.global;
const services = useManagedServicesStore();
const projects = ref<WorkspaceProject[]>([]);
const checkouts = shallowRef<WorkspaceServiceCheckout[]>([]);
const repositoryPaths = ref<string[]>([]);
const retained = computed(() => visibleManagedServiceInstances(services.instancesForWorkspace(props.workspaceId)));
const mainProjects = computed(() => projects.value.filter(item => !checkoutView.value.owners.has(item.path)));
const openLogs = ref(new Set<string>());
function logKey(item: ManagedServiceInstance) {
  return JSON.stringify([item.workspaceId, item.cwd, item.definitionId]);
}
function toggleLog(item: ManagedServiceInstance) {
  const key = logKey(item);
  if (openLogs.value.has(key)) openLogs.value.delete(key);
  else openLogs.value.add(key);
}
// A manually configured service may lack a framework marker. Keep its controls and retained logs in the same tree.
const catalogProjects = computed<CatalogProject[]>(() => {
  const entries: CatalogProject[] = [...mainProjects.value];
  if (!loading.value) {
    const seen = new Set(entries.map(item => item.path));
    for (const path of new Set(retained.value.map(item => item.cwd))) {
      if (!seen.has(path) && !checkoutView.value.owners.has(path)) entries.push(directoryProject(path, props.workspaceRoot ?? "", "managed"));
    }
  }
  return entries;
});
const truncated = ref(false);
const scannedDirectories = ref(0);
const plugins = ref<WorkspaceProjectPlugin[]>([]);
const emptyOrganization = (): WorkspaceProjectOrganization => ({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true });
const organization = ref<WorkspaceProjectOrganization>(emptyOrganization());
const creatingGroup = ref(false);
const newGroupName = ref("");
const newGroupPaths = ref<string[]>([]);
const editingGroupId = ref("");
const editingGroupName = ref("");
const managingGroupId = ref("");
const savingOrganization = ref(false);
const expansion = ref(new Map<string, boolean>());
const expandedScripts = ref<string[]>([]);
const pluginsOpen = ref(false);
const loading = ref(false);
const working = ref(false);
const error = ref("");
const creating = ref(false);
const iconOptions = (["code", "node", "vue", "nuxt", "java", "spring", "python"] as const).map(value => ({ label: value, value }));
const manifest = ref({ id: "", name: "", language: "", framework: "", icon: "code" as WorkspaceProjectPlugin["icon"], markers: "", dependencies: "", commands: "" });
type ProjectCommand = WorkspaceProject["commands"][number];
type LaunchChoice = WorkspaceProjectLaunchRequest["choice"];
const portEdits = ref<Record<string, string | number>>({});
const review = shallowRef<{
  project: WorkspaceProject; command: ProjectCommand; main: ManagedServiceInstance[];
  localPorts: number[]; choice?: LaunchChoice;
} | null>(null);
const launchErrors = ref(new Map<string, string>());
// Stopping a main checkout is part of the same command, even before launch IPC starts.
const starting = ref(new Set<string>());
const busy = computed(() => working.value || services.pending);
function isStarting(project: WorkspaceProject, command: ProjectCommand) {
  return starting.value.has(portKey(project, command))
    || services.isLaunching(props.workspaceId, project.path, command.command);
}
let launchVersion = 0;
function resetLaunch() {
  launchVersion++;
  review.value = null;
  launchErrors.value.clear();
  starting.value.clear();
  portEdits.value = {};
}
watch(() => props.workspaceId, resetLaunch);
onUnmounted(resetLaunch);
const active = new Set(["reserved", "starting", "ready", "unhealthy", "stopping", "cleanup-unconfirmed", "unknown"]);
const instances = computed(() => services.instancesForWorkspace(props.workspaceId).filter(item => active.has(item.status)));
const listeners = shallowRef<WorkspaceLocalService[] | null>();
// Once a listener is managed, a stop must not resurrect its previous snapshot as a local service.
watch(instances, managed => {
  if (listeners.value?.length) listeners.value = visibleLocalServices(listeners.value, managed);
});
const checkoutPaths = computed(() => new Set(checkouts.value.map(item => item.path)));
const localServices = computed(() => {
  const known = new Set(projects.value.map(item => item.path));
  return (listeners.value ?? []).filter(item => known.has(item.projectPath) || checkoutPaths.value.has(item.projectPath));
});
const localCount = computed(() => listeners.value == null ? null : localServices.value.length);
const checkoutView = computed(() => serviceCheckouts(projects.value, checkouts.value, instances.value, localServices.value));
defineExpose({ load, localCount, repositoryPaths });
const states = computed(() => checkoutView.value.states);
function branchLabel(path: string) {
  const link = checkoutView.value.links.get(path);
  const version = instances.value.find(item => item.cwd === path)?.version;
  const head = version?.head || link?.head;
  return version?.branch || link?.branch || (head ? t("workspaceManagement.detached") + ' · ' + head.slice(0, 8) : "");
}
function byService(a: ManagedServiceInstance, b: ManagedServiceInstance) {
  return a.name.localeCompare(b.name) || a.definitionId.localeCompare(b.definitionId)
    || (a.ports[0] ?? 0) - (b.ports[0] ?? 0) || a.startedAt - b.startedAt;
}
function otherInstances(project: WorkspaceProject) {
  return retained.value.filter(item => item.cwd === project.path &&
    !project.commands.some(command => matchesProjectCommand(project, command, item))).sort(byService);
}
function historyFor(project: WorkspaceProject, command: ProjectCommand) {
  return retained.value.filter(item => matchesProjectCommand(project, command, item));
}
// Old failures on other ports should not displace the current interactive menu.
function commandRuns(project: WorkspaceProject, command: ProjectCommand) {
  const items = historyFor(project, command);
  const current = items.filter(item => active.has(item.status)).sort(byService);
  const previous = items.filter(item => !active.has(item.status)).sort((a, b) => b.startedAt - a.startedAt);
  if (!current.length && previous.length) current.push(previous.shift()!);
  return { current, previous };
}
function running(project: WorkspaceProject) {
  const group = states.value.get(project.path);
  return !!(group?.has("ready") || group?.has("local") || group?.has("listening") || group?.has("process"));
}
function stateLabel(status: ProjectState, path?: string) {
  if (path && (status === "local" || status === "ready" || status === "listening" || status === "process") && checkoutView.value.liveCopies.has(path)
    && !checkoutView.value.liveMain.has(path)) return t("workspaceManagement.treeRunning");
  if (status === "waiting") return t("workspaceManagement.terminalWaiting");
  if (status === "local") return t("workspaceManagement.localRunning");
  if (status === "ready") return t("workspaceManagement.serviceRunning");
  return runningStatus(status);
}
function projectDescription(node: ProjectBranch) {
  const { project, runningChildren, children } = node;
  const descendants = runningChildren ? t("workspaceManagement.activeChildren", { count: runningChildren })
    : children.length ? t("workspaceManagement.childProjects", { count: children.length }) : "";
  if (project.kind === "repository") return descendants;
  const group = states.value.get(project.path);
  if (!group) return descendants || projectStatus(project);
  return [...group].map(([state, ports]) => [stateLabel(state, project.path), ...ports].join(" ")).concat(descendants).filter(Boolean).join(", ");
}
// Stopping the last service must not collapse its group while the user is reviewing its logs.
const revealed = ref(new Set<string>());
watch(states, snapshot => {
  for (const path of snapshot.keys()) revealed.value.add(path);
});
const groupedPaths = computed(() => new Set(organization.value.groups.flatMap(group => group.projectPaths)));
const orderedGroups = computed(() => [...organization.value.groups].sort((a, b) => Number(b.pinned) - Number(a.pinned)));
const otherProjects = computed(() => catalogProjects.value.filter(project => project.kind || !groupedPaths.value.has(project.relativePath)));
const catalogSections = computed(() => [...orderedGroups.value, null].map(group => {
  const items: CatalogProject[] = group ? catalogProjects.value.filter(project => !project.kind && group.projectPaths.includes(project.relativePath)) : otherProjects.value;
  const collapsed = group ? group.collapsed : organization.value.otherCollapsed;
  const manual = group ? group.collapseSetByUser : organization.value.otherCollapseSetByUser;
  return {
    id: group?.id ?? "other", name: group?.name ?? t("workspaceManagement.otherProjects"), group, projects: items,
    tree: projectTree(items, repositoryPaths.value, props.workspaceRoot ?? "", organization.value.pinnedProjectPaths, running),
    runningCount: items.filter(running).length,
    collapsed: collapsed && (manual === true || !items.some(item => revealed.value.has(item.path) || item.kind || organization.value.pinnedProjectPaths.includes(item.relativePath))),
  };
}));
function isExpanded(node: ProjectBranch): boolean {
  const { project, children } = node;
  // Expose the hierarchy and all live ports first. Long script lists belong behind each leaf.
  return expansion.value.get(project.path) ?? (children.length > 0 || catalogProjects.value.length <= 1 || project.kind === "managed");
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

function localFor(project: WorkspaceProject | string, command?: ProjectCommand) {
  const path = typeof project === "string" ? project : project.path;
  return localServices.value.filter(item => item.projectPath === path && (!command || item.command === command.command ||
    (!item.command && !!command.port && item.ports.includes(command.port))));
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
function scriptGroups(project: WorkspaceProject) {
  type ScriptRow = { command: ProjectCommand; runs: ReturnType<typeof commandRuns> };
  const residentCommands: ScriptRow[] = [];
  const tools: ScriptRow[] = [];
  for (const command of project.commands) {
    const runs = commandRuns(project, command);
    // Runtime status changes the controls on a row, never its group or position.
    const resident = canEditPort(project, command) || /^(dev|preview|serve|start|watch)(?:$|:)/i.test(command.name);
    (resident ? residentCommands : tools).push({ command, runs });
  }
  const previewSize = Math.max(1, 3 - residentCommands.length);
  const shown = expandedScripts.value.includes(project.path) ? tools
    : tools.filter(({ command, runs }, index) => index < previewSize || runs.current.some(item => active.has(item.status))
      || localFor(project, command).length || isStarting(project, command) || launchErrors.value.has(portKey(project, command)));
  return [
    { id: "services", commands: residentCommands, hidden: 0 },
    { id: "tools", commands: shown, hidden: expandedScripts.value.includes(project.path) ? Math.max(0, tools.length - previewSize) : tools.length - shown.length },
  ].filter(group => group.commands.length);
}
function toggleScripts(path: string) { expandedScripts.value = expandedScripts.value.includes(path) ? expandedScripts.value.filter(item => item !== path) : [...expandedScripts.value, path]; }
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
    checkouts.value = scan.serviceCheckouts ?? [];
    repositoryPaths.value = scan.repositoryPaths ?? [];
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
  listeners.value = undefined;
  projects.value = [];
  revealed.value = new Set(states.value.keys());
  organization.value = emptyOrganization();
  truncated.value = false;
  expansion.value.clear();
  checkouts.value = [];
  repositoryPaths.value = [];
  openLogs.value.clear();
  expandedScripts.value = [];
  closeGroupForm();
  editingGroupId.value = managingGroupId.value = "";
  void load();
}, { immediate: true });
// Open once per prompt. Subsequent ANSI redraws must not undo a manual collapse.
watch(() => instances.value.filter(item => item.terminal === "waiting"), (items, previous) => {
  for (const item of items) {
    if (previous?.some(old => old.id === item.id)) continue;
    openLogs.value.add(logKey(item));
    expansion.value.set(checkoutView.value.owners.get(item.cwd) ?? item.cwd, true);
  }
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
function closeGroupForm() {
  creatingGroup.value = false;
  newGroupName.value = "";
  newGroupPaths.value = [];
}
function toggleNewGroupProject(path: string) {
  const current = newGroupPaths.value;
  newGroupPaths.value = current.includes(path) ? current.filter(item => item !== path) : [...current, path];
}
async function createGroup() {
  const name = newGroupName.value.trim();
  if (!name) { error.value = "请输入分组名称"; return; }
  const id = `group-${crypto.randomUUID()}`;
  const projectPaths = [...newGroupPaths.value];
  if (await saveOrganization(draft => draft.groups.push({ id, name, projectPaths, pinned: false, collapsed: false }))) closeGroupForm();
}
async function renameGroup(group: WorkspaceProjectGroup) {
  const name = editingGroupName.value.trim();
  if (!name) { error.value = "请输入分组名称"; return; }
  if (await saveOrganization(draft => { const target = draft.groups.find(item => item.id === group.id); if (target) target.name = name; })) editingGroupId.value = "";
}
async function toggleGroup(group: WorkspaceProjectGroup | null, collapsed: boolean) {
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
function mainService(project: WorkspaceProject, command: ProjectCommand) {
  const owner = checkoutView.value.owners.get(project.path);
  const parent = projects.value.find(item => item.path === owner);
  const primary = parent?.commands.find(item => item.name === command.name);
  if (!parent || !primary) return;
  const main = instancesForCommand(parent, primary);
  const localPorts = localFor(parent, primary).flatMap(item => item.ports);
  if (main.length || localPorts.length) return { main, localPorts };
}
async function launch(project: WorkspaceProject, command: ProjectCommand, choice?: LaunchChoice, decision?: "keep" | "stop") {
  if (working.value || isStarting(project, command) || !command.command) return;
  const key = portKey(project, command);
  const entered = String(portEdits.value[key] ?? "").trim();
  if (entered && !validPort(entered)) {
    launchErrors.value.set(key, t("workspaceManagement.portsInvalid"));
    return;
  }
  const primary = mainService(project, command);
  if (primary && !decision) {
    review.value = { project, command, choice, ...primary };
    return;
  }
  const reviewed = review.value;
  review.value = null;
  const request = launchVersion;
  launchErrors.value.delete(key);
  starting.value.add(key);
  try {
    if (decision === "stop" && primary) {
      // Recheck the exact generation the user saw. Never stop a replacement or an unrelated listener.
      const item = primary.main[0];
      if (!item || primary.main.length !== 1 || primary.localPorts.length || !serviceCanStop(item) ||
          reviewed?.main[0]?.id !== item.id || reviewed.main[0].startedAt !== item.startedAt ||
          services.validationFor(item) || !await services.controlShared("stop", item)) {
        if (request !== launchVersion) return;
        launchErrors.value.set(key, (item && services.actionErrors[item.id]) || t("workspaceManagement.primaryChanged"));
        return;
      }
      if (request !== launchVersion) return;
      if (mainService(project, command)) {
        launchErrors.value.set(key, t("workspaceManagement.primaryChanged"));
        return;
      }
    }
    const owner = checkoutView.value.owners.get(project.path);
    const linked = owner && !projects.value.some(item => item.path === project.path);
    let port = entered ? Number(entered) : undefined;
    if (decision === "keep" && primary) {
      const occupied = [...primary.main.flatMap(item => item.ports), ...primary.localPorts];
      const preferred = port || command.port || occupied[0];
      if (preferred && occupied.includes(preferred) && projectCommandOnPort(project, command, preferred)) {
        choice = "new-port";
        if (!command.port) port = preferred;
      }
    }
    const result = await services.launchProject({
      workspaceId: props.workspaceId, projectPath: linked ? owner : project.path, command: command.command,
      ...(linked && { checkoutPath: project.path }), ...(choice && { choice }), ...(port && { portOverride: port }),
    });
    if (request !== launchVersion) return;
    if (!result.ok && result.code === "cancelled") return;
    if (result.ok) {
      const status = t(result.reused ? "workspaceManagement.serviceReused" : "workspaceManagement.serviceStarted");
      toast.ok(`${project.name} · ${command.name} · ${status}`);
    } else {
      launchErrors.value.set(key, workspaceErrorMessage(result.error || t("workspaceManagement.actionFailed")));
      const failed = retained.value.find(item => item.id === result.instanceId);
      if (failed) openLogs.value.add(logKey(failed));
    }
  } catch (cause) {
    if (request === launchVersion) launchErrors.value.set(key, workspaceErrorMessage(cause));
  } finally {
    if (request === launchVersion) starting.value.delete(key);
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
  <DefineInstance v-slot="{ item }">
    <ServiceInstanceControls :instance="item" :expanded="openLogs.has(logKey(item))" @toggle="toggleLog(item)"
      @control="(action, target) => emit('control', action, target)" />
  </DefineInstance>
  <DefineScripts v-slot="{ project }">
    <div v-for="group in scriptGroups(project)" :key="group.id" class="script-group" :class="{ 'tools-grid': group.id === 'tools' }">
      <h4>{{ t(group.id === "services" ? "workspaceManagement.residentServices" : "workspaceManagement.buildTools") }}</h4>
      <div v-for="{ command, runs } in group.commands" :key="command.command || command.name" class="script" :class="{ 'script-active': runs.current.some(item => item.status === 'ready' && item.terminal !== 'waiting') || localFor(project, command).length }">
        <Button v-if="group.id === 'tools'" variant="outline" size="xs" class="task-command"
          :disabled="working || isStarting(project, command) || !command.command || !!instanceFor(project, command) || !!localFor(project, command).length" :title="!command.command ? t('workspaceManagement.serviceNoCommand') : command.script || command.command"
          @click="launch(project, command)"><Play class="size-3" aria-hidden="true" /><span>{{ command.name }}</span></Button>
        <template v-else>
          <div class="script-label"><Tag size="compact" variant="outline" class="command-tag">{{ command.name }}</Tag><span class="meta mono script-body" :title="command.script || command.command">{{ command.command || '手动添加启动命令' }}<span v-if="command.script"> · {{ command.script }}</span></span></div>
          <Input v-if="!instanceFor(project, command) && !localFor(project, command).length && canEditPort(project, command)"
            v-model="portEdits[portKey(project, command)]" class="port-input" inputmode="numeric"
            :disabled="working || isStarting(project, command)" :placeholder="command.port ? String(command.port) : t('workspaceManagement.optionalPort')"
            :title="!projectCommandOnPort(project, command, command.port || 1) ? t('workspaceManagement.probeOnly') : undefined"
            :aria-label="`${project.name} ${command.name} ${t('workspaceManagement.servicePort')}`" />
          <span v-if="isStarting(project, command) && !instanceFor(project, command)" class="meta" role="status">{{ runningStatus("starting") }}…</span>
          <Button v-else-if="!localFor(project, command).length && !instanceFor(project, command)" variant="outline" size="xs" class="script-start"
            :disabled="working || isStarting(project, command) || !command.command" :title="!command.command ? t('workspaceManagement.serviceNoCommand') : undefined"
            @click="launch(project, command)">{{ t(canEditPort(project, command) ? "workspaceManagement.serviceStart" : "workspaceManagement.serviceRun") }}</Button>
        </template>
        <span v-if="group.id === 'tools' && isStarting(project, command) && !instanceFor(project, command)" class="meta" role="status">{{ runningStatus("starting") }}…</span>
        <Instance v-for="item in runs.current" :key="item.id" :item="item" />
        <Disclosure v-if="runs.previous.length" class="previous-runs">
          <template #summary>{{ t("workspaceManagement.previousRuns", { count: runs.previous.length }) }}</template>
          <div v-for="item in runs.previous" :key="item.id" class="script"><Instance :item="item" /></div>
        </Disclosure>
        <LocalServiceLogs v-for="item in localFor(project, command)" :key="[item.projectPath, ...item.pids, ...item.ports].join(',')" :workspace-id="workspaceId" :listener="item" />
        <Button v-if="instanceFor(project, command)?.status === 'ready' && supportsNewPort(project, command)"
          variant="ghost" size="xs" :disabled="working || isStarting(project, command)" @click="launch(project, command, 'new-port')">{{ t("workspaceManagement.serviceAnother") }}</Button>
        <p v-if="launchErrors.has(portKey(project, command))" class="error command-error" role="alert">
          {{ launchErrors.get(portKey(project, command)) }}
        </p>
      </div>
      <Button v-if="group.hidden" variant="ghost" size="xs" class="more-scripts" :aria-expanded="expandedScripts.includes(project.path)" @click="toggleScripts(project.path)">{{ expandedScripts.includes(project.path) ? t("workspaceManagement.hideScripts") : t("workspaceManagement.moreScripts", { count: group.hidden }) }}<ChevronDown class="size-3" aria-hidden="true" /></Button>
    </div>
    <div v-for="item in otherInstances(project)" :key="item.id" class="script">
      <span class="script-label">{{ item.name }}</span>
      <Instance :item="item" />
    </div>
    <LocalServiceLogs v-for="item in localFor(project).filter(local => !project.commands.some(cmd => localFor(project, cmd).includes(local)))"
      :key="[item.projectPath, ...item.pids, ...item.ports].join(',')" :workspace-id="workspaceId" :listener="item" />
  </DefineScripts>
  <section class="catalog" :aria-label="t('workspaceManagement.projects')">
    <p v-if="loading" class="meta" role="status">{{ t("workspaceManagement.scanningProjects") }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="listeners === null" class="error" role="status">{{ t('workspaceManagement.localUnavailable') }}</p>
    <p v-if="truncated" class="error" role="alert">已扫描 {{ scannedDirectories }} 个目录，仍有目录未扫描。请缩小工作区或拆分为多个工作区后刷新。</p>
    <p v-if="!loading && !error && !catalogProjects.length" class="meta">{{ t("workspaceManagement.noProjects") }}</p>
    <div class="catalog-heading group-heading">
      <h3>{{ t("workspaceManagement.projects") }}</h3>
      <Button variant="outline" size="xs" :disabled="savingOrganization" :aria-expanded="creatingGroup"
        @click="creatingGroup ? closeGroupForm() : (creatingGroup = true)">
        <Plus class="size-3.5" aria-hidden="true" />{{ t("workspaceManagement.newGroup") }}
      </Button>
    </div>
    <div v-if="creatingGroup" class="group-create">
      <Input v-model="newGroupName" maxlength="80" :placeholder="t('workspaceManagement.groupExample')" :aria-label="t('workspaceManagement.groupName')"
        :disabled="savingOrganization" @keydown.enter="!$event.isComposing && createGroup()" />
      <GroupProjectPicker v-if="projects.length" :aria-label="t('workspaceManagement.projects')" :projects="mainProjects"
        :repositories="repositoryPaths" :root="workspaceRoot" :selected="newGroupPaths"
        :disabled="savingOrganization" @toggle="toggleNewGroupProject" />
      <div class="actions">
        <Button size="sm" variant="ghost" :disabled="savingOrganization" @click="closeGroupForm">{{ t('workspaceManagement.cancel') }}</Button>
        <Button size="sm" :disabled="savingOrganization || !newGroupName.trim()" @click="createGroup">{{ t('workspaceManagement.groupCreate') }}</Button>
      </div>
    </div>
    <section v-for="section in catalogSections" :key="section.id" class="project-section" :aria-label="section.name">
      <div class="section-heading">
        <Button variant="ghost" size="sm" class="section-toggle" :aria-expanded="!section.collapsed" :aria-label="`${section.collapsed ? '展开' : '折叠'} ${section.name}`" @click="toggleGroup(section.group, !section.collapsed)"><ChevronRight v-if="section.collapsed" class="size-3.5" aria-hidden="true" /><ChevronDown v-else class="size-3.5" aria-hidden="true" /><strong>{{ section.name }}</strong><span class="meta">{{ section.projects.length }}</span>
          <span v-if="section.collapsed && section.runningCount" class="section-running"><span class="port-dot" />{{ t('workspaceManagement.serviceRunning') }} {{ section.runningCount }}</span>
        </Button>
        <template v-if="section.group">
          <Button variant="ghost" size="icon-xs" :aria-label="`${section.group.pinned ? '取消置顶' : '置顶'}分组 ${section.name}`" :title="section.group.pinned ? '取消置顶' : '置顶分组'" :disabled="savingOrganization" @click="toggleGroupPin(section.group)"><Star class="size-3.5" :class="{ pinned: section.group.pinned }" aria-hidden="true" /></Button>
          <Button variant="ghost" size="xs" :aria-expanded="managingGroupId === section.id" @click="managingGroupId = managingGroupId === section.id ? '' : section.id">{{ t('workspaceManagement.groupManage') }}</Button>
          <Button variant="ghost" size="xs" @click="editingGroupId = section.id; editingGroupName = section.name">重命名</Button>
          <Button variant="ghost" size="icon-xs" :aria-label="`删除分组 ${section.name}`" :disabled="savingOrganization" @click="saveOrganization(draft => { draft.groups = draft.groups.filter(item => item.id !== section.group?.id); })"><Trash2 class="size-3.5" aria-hidden="true" /></Button>
        </template>
      </div>
      <div v-if="section.group && editingGroupId === section.id" class="group-form"><Input variant="bare" v-model="editingGroupName" maxlength="80" :aria-label="`重命名 ${section.name}`" @keydown.enter="renameGroup(section.group)" /><Button size="xs" :disabled="savingOrganization" @click="renameGroup(section.group)">保存</Button><Button size="xs" variant="ghost" @click="editingGroupId = ''">取消</Button></div>
      <GroupProjectPicker v-if="section.group && managingGroupId === section.id" class="group-edit"
        :aria-label="t('workspaceManagement.groupProjects', { name: section.name })" :projects="mainProjects" :repositories="repositoryPaths" :root="workspaceRoot"
        :selected="section.group.projectPaths" :disabled="savingOrganization" @toggle="toggleGroupProject(section.group!, $event)" />
      <p v-if="!section.collapsed && !section.projects.length" class="meta group-empty">{{ section.group ? '该分组暂无项目，点击“管理项目”添加。' : '所有项目已加入分组。' }}</p>
      <WorkspaceProjectTree v-if="!section.collapsed" class="section-projects" :nodes="section.tree" :expanded="isExpanded">
        <template #default="{ node, project, open }">
          <article class="project" :class="{ 'project-active': node.running, 'project-live-branch': node.runningChildren, 'project-repo': project.kind === 'repository' }">
            <Button variant="ghost" class="project-toggle" :aria-expanded="open"
              :aria-label="t(open ? 'workspaceManagement.collapseProject' : 'workspaceManagement.expandProject', { name: project.name })"
              :aria-description="projectDescription(node)"
              @click="expansion.set(project.path, !open)">
              <ChevronDown v-if="open" class="project-chevron" aria-hidden="true" /><ChevronRight v-else class="project-chevron" aria-hidden="true" />
              <span v-if="project.kind" class="project-icon"><FolderGit2 class="size-4" aria-hidden="true" /></span>
              <span v-else class="project-icon" :title="`${project.language} · ${project.framework}`"><img v-if="imageOf(project.icon)" :src="imageOf(project.icon)" alt="" class="size-4" /><component :is="iconOf(project.icon)" v-else class="size-4" aria-hidden="true" /><span v-if="['TypeScript', 'JavaScript', 'Python'].includes(project.language)" class="project-language" :class="{ 'project-language-js': project.language === 'JavaScript' }">{{ project.language === 'TypeScript' ? 'TS' : project.language === 'JavaScript' ? 'JS' : 'PY' }}</span></span>
              <span class="project-heading" :title="project.path"><strong>{{ project.name }}</strong><span v-if="project.relativePath !== project.name && project.relativePath !== '.'" class="meta mono path">{{ project.relativePath }}</span><span v-if="branchLabel(project.path)" class="checkout-ref"><GitBranch class="size-3" />{{ branchLabel(project.path) }}</span></span>
              <span :class="project.kind === 'managed' ? 'managed-ports' : 'project-ports'">
                <span v-for="[status, ports] in project.kind === 'repository' ? [] : states.get(project.path)" :key="status" class="project-state" :data-state="status"
                  :title="status === 'local' ? t('workspaceManagement.localReadonly') : undefined">
                  <span class="state-name"><span class="port-dot" aria-hidden="true" />{{ stateLabel(status, project.path) }}</span>
                  <Tag v-for="port in ports" :key="port" size="compact" variant="outline" class="port-tag">:{{ port }}</Tag>
                </span>
                <span v-if="node.runningChildren" class="section-running"><span class="port-dot" aria-hidden="true" />{{ t("workspaceManagement.activeChildren", { count: node.runningChildren }) }}</span>
                <span v-else-if="(project.kind === 'repository' || !states.has(project.path)) && node.children.length" class="status-pill">{{ t("workspaceManagement.childProjects", { count: node.children.length }) }}</span>
                <span v-else-if="!states.has(project.path)" class="status-pill">{{ projectStatus(project) }}</span>
              </span>
            </Button>
            <Button v-if="!project.kind" variant="ghost" size="icon-xs" class="project-pin" :aria-label="`${organization.pinnedProjectPaths.includes(project.relativePath) ? '取消置顶' : '置顶'}项目 ${project.name}`" :disabled="savingOrganization" @click="toggleProjectPin(project)"><Star class="size-3.5" :class="{ pinned: organization.pinnedProjectPaths.includes(project.relativePath) }" aria-hidden="true" /></Button>
            <div v-if="open && project.kind !== 'repository'" class="project-body">
              <ProjectScripts :project="project" />
              <p v-if="!project.kind && !node.children.length && !project.commands.length && !states.has(project.path)" class="meta">{{ t('workspaceManagement.serviceNoScripts') }}</p>
              <Disclosure v-if="checkoutView.children.has(project.path)" class="checkout-list">
                <template #summary>
                  <GitBranch class="size-3.5" />{{ t('workspaceManagement.worktrees', { count: checkoutView.children.get(project.path)?.length }) }}
                  <span v-if="checkoutView.liveCopies.has(project.path)" class="section-running">
                    <span class="port-dot" />{{ t("workspaceManagement.serviceRunning") }} {{ checkoutView.liveCopies.get(project.path)?.size }}
                  </span>
                </template>
                <section v-for="copy in checkoutView.children.get(project.path)" :key="copy.path" class="checkout-row">
                  <div class="checkout-identity">
                    <strong>{{ branchLabel(copy.path) || t('workspaceManagement.workingCopy') }}</strong>
                    <span class="meta mono">{{ copy.relativePath }}</span>
                  </div>
                  <ProjectScripts :project="copy" />
                </section>
              </Disclosure>
            </div>
          </article>
        </template>
      </WorkspaceProjectTree>
    </section>
    <Dialog :open="!!review" @update:open="open => { if (!open) review = null; }">
      <DialogContent v-if="review" class="launch-dialog" :show-close-button="false">
        <DialogTitle class="text-sm font-semibold">{{ t("workspaceManagement.switchTree") }}</DialogTitle>
        <DialogDescription>{{ t("workspaceManagement.switchHint") }}</DialogDescription>
        <div class="launch-command">
          <strong>{{ review.project.name }} · {{ review.command.name }}</strong>
          <p v-for="item in review.main" :key="item.id" class="mono">{{ item.cwd }} · {{ item.ports.map(port => ':' + port).join(', ') }}</p>
          <p v-if="review.localPorts.length" class="meta">{{ t('workspaceManagement.localReadonly') }} · {{ review.localPorts.join(', ') }}</p>
          <p class="meta mono">→ {{ review.project.path }}</p>
        </div>
        <div class="actions">
          <Button variant="ghost" size="sm" @click="review = null">{{ t("workspaceManagement.cancel") }}</Button>
          <Button variant="outline" size="sm" :disabled="working || isStarting(review.project, review.command)" @click="launch(review.project, review.command, review.choice, 'keep')">{{ t("workspaceManagement.keepMain") }}</Button>
          <Button v-if="review.main.length === 1 && !review.localPorts.length && serviceCanStop(review.main[0]!)"
            size="sm" :disabled="working || isStarting(review.project, review.command) || !!services.validationFor(review.main[0]!)" @click="launch(review.project, review.command, review.choice, 'stop')">{{ t("workspaceManagement.stopMain") }}</Button>
        </div>
      </DialogContent>
    </Dialog>
    <div class="plugins"><div class="catalog-heading"><Button variant="ghost" size="sm" :aria-expanded="pluginsOpen" @click="pluginsOpen = !pluginsOpen"><ChevronDown v-if="pluginsOpen" class="size-3.5" /><ChevronRight v-else class="size-3.5" />{{ t("workspaceManagement.projectPlugins") }} · {{ plugins.length }}</Button><Button v-if="pluginsOpen" variant="outline" size="xs" @click="creating = !creating">{{ creating ? "取消" : "创建插件" }}</Button></div><p v-if="pluginsOpen" class="meta">声明标记文件、依赖名和命令。插件清单保存在用户目录，不执行插件代码。</p>
      <div v-if="pluginsOpen && creating" class="plugin-form">
        <Input variant="bare" v-model="manifest.id" placeholder="插件 ID，如 my-framework" aria-label="插件 ID" />
        <Input variant="bare" v-model="manifest.name" placeholder="名称" aria-label="插件名称" />
        <Input variant="bare" v-model="manifest.language" placeholder="语言" aria-label="语言" />
        <Input variant="bare" v-model="manifest.framework" placeholder="框架" aria-label="框架" />
        <FieldSelect v-model="manifest.icon" aria-label="图标" :options="iconOptions" />
        <Input variant="bare" v-model="manifest.markers" placeholder="标记文件，逗号分隔，如 pyproject.toml" aria-label="标记文件" />
        <Input variant="bare" v-model="manifest.dependencies" placeholder="依赖名，逗号分隔，可选" aria-label="依赖名" />
        <Textarea variant="bare" v-model="manifest.commands" rows="3" placeholder="每行：名称:端口=命令（端口可选）" aria-label="启动命令" />
        <Button size="xs" :disabled="busy" @click="install">安装插件</Button>
      </div>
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
.checkout-list { border-top:1px solid var(--color-line-soft); margin-top:8px; }
.checkout-list :deep(.disclosure-trigger),.checkout-ref,.checkout-identity { display:flex; gap:6px; align-items:center; font-size:var(--font-size-xs); }
.checkout-list :deep(.disclosure-trigger) { min-height:var(--control-h-sm); font-weight:500; }
.checkout-row { border-left:2px solid var(--color-line); margin:8px 0 0 5px; padding-left:10px; min-width:0; }
.checkout-identity { flex-wrap:wrap; overflow-wrap:anywhere; padding-bottom:6px; }
.checkout-ref { overflow-wrap:anywhere; color:var(--color-mut); font-family:var(--font-mono); }
.project-section { margin-top:6px; }
.group-form { display:flex; flex-wrap:wrap; gap:6px; padding:8px 6px; }
.group-form input { flex:1; min-width:100px; padding:5px 8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); color:var(--color-txt); font-size:12px; }
.group-create,.group-edit { margin:6px 0; padding:8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-md); }
.group-create { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; }
.group-create .actions { justify-content:flex-end; }
.group-empty { padding:10px 8px 4px; }
.pinned { fill:var(--agent-approval); color:var(--agent-approval); }
.section-projects { margin-top:6px; }
.project { container-type:inline-size; position:relative; border:1px solid var(--color-line-soft); border-radius:var(--radius-lg); background:var(--color-panel); overflow:hidden; }
.project-live-branch { border-color:color-mix(in srgb,var(--color-ok) 46%,var(--color-line-soft)); }
.project-live-branch .project-toggle { background:color-mix(in srgb,var(--color-ok) 6%,var(--color-panel)); }
.project-active { border-color:color-mix(in srgb,var(--color-ok) 68%,var(--color-line)); }
.project-active .project-toggle { background:color-mix(in srgb,var(--color-ok) 14%,var(--color-panel)); }
.project-active .project-heading strong,.project-live-branch .project-heading strong { color:color-mix(in srgb,var(--color-ok) 72%,var(--color-txt-strong)); }
.project-toggle:is(:hover,:focus-visible) { background:var(--color-menu-hover); }
.project-toggle:focus-visible { border-color:var(--ring); }
.project-repo .project-toggle { padding-right:12px; }
.project-toggle { white-space:normal; overflow-wrap:anywhere; display:flex; align-items:center; justify-content:flex-start; gap:10px; width:100%; height:auto; min-height:54px; padding:10px 36px 10px 10px; text-align:left; border-radius:0; }
.project-pin { position:absolute; right:7px; top:14px; }
.project-chevron { flex:none; width:14px; height:14px; color:var(--color-dim); }
.project-icon { position:relative; display:inline-flex; flex:none; align-items:center; justify-content:center; width:30px; height:30px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-panel); color:var(--color-mut); }
.project-live-branch .project-icon,.project-active .project-icon { color:var(--color-ok); border-color:color-mix(in srgb,var(--color-ok) 42%,var(--color-line-soft)); }
.project-language { position:absolute; right:-2px; bottom:-3px; padding:0 2px; border-radius:2px; background:var(--color-blue); color:var(--color-panel); font:600 9px/12px var(--font-sans); }
.project-language-js { background:var(--agent-approval); }
.project-heading { display:flex; gap:2px; flex:1; flex-direction:column; min-width:0; line-height:1.25; }
.project-heading strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-txt-strong); font-size:var(--font-size-sm); font-weight:600; }
.project-heading .path { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-dim); }
.project-ports,.managed-ports { display:flex; flex:none; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:4px; max-width:50%; }
.project-state,.state-name,.section-running { display:inline-flex; align-items:center; gap:5px; font-size:var(--font-size-xs); font-weight:500; line-height:16px; }
.project-state { flex-wrap:wrap; max-width:100%; color:var(--color-dim); }
.project-state:is([data-state="local"],[data-state="ready"],[data-state="listening"]),.section-running { color:var(--color-ok); }
.project-state:is([data-state="unhealthy"],[data-state="cleanup-unconfirmed"],[data-state="unknown"]) { color:var(--color-err); }
.port-tag { color:inherit; border-color:color-mix(in srgb,currentColor 30%,var(--color-line-soft)); background:color-mix(in srgb,currentColor 8%,transparent); font-family:var(--font-mono); }
.status-pill { padding:3px 8px; border-radius:999px; background:var(--color-chip-bg); color:var(--color-mut); font-size:var(--font-size-xs); line-height:16px; }
.port-dot { display:block; flex:none; width:6px; height:6px; border-radius:50%; background:currentColor; }
.project-body { padding:10px 12px; border-top:1px solid var(--color-line-soft); }
.project-body:empty { display:none; }
.script-group h4 { flex-basis:100%; margin:0; font-size:var(--font-size-xs); font-weight:500; line-height:1.5; color:var(--color-mut); }
.tools-grid { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
.script-group + .tools-grid { border-top:1px solid var(--color-line-soft); padding-top:8px; }
.tools-grid .script { padding:0; min-height:0; border:0; max-width:100%; }
.task-command { max-width:100%; font-family:var(--font-mono); font-weight:500; }
.task-command span { white-space:nowrap; text-overflow:ellipsis; overflow:hidden; }
.task-command svg { color:var(--color-mut); }
.more-scripts[aria-expanded=true] svg { transform:rotate(180deg); }
.script { display:flex; align-items:center; flex-wrap:wrap; gap:6px; min-width:0; min-height:38px; padding:8px 0; }
.script + .script { border-top:1px solid var(--color-line-soft); }
.script-label { display:flex; flex:1 1 110px; align-items:center; gap:6px; min-width:0; }
.command-tag { flex:none; max-width:55%; font-family:var(--font-mono); font-weight:600; }
.project-state[data-state="waiting"] { color:var(--agent-approval); }
.previous-runs { flex-basis:100%; order:3; min-width:0; color:var(--color-mut); font-size:var(--font-size-xs); }
.previous-runs :deep(.disclosure-trigger) { width:fit-content; padding-block:3px; }
.script-active .command-tag { border-color:color-mix(in srgb,var(--color-ok) 32%,var(--color-line-soft)); background:color-mix(in srgb,var(--color-ok) 9%,transparent); color:var(--color-ok); }
.script-body { display:block; min-width:0; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.script-start { margin-left:auto; border-color:color-mix(in srgb,var(--color-ok) 34%,var(--color-line-soft)); background:color-mix(in srgb,var(--color-ok) 11%,transparent); color:var(--color-ok); }
.more-scripts { white-space:normal; height:auto; min-height:var(--control-h-xs); text-align:left; overflow-wrap:anywhere; max-width:100%; padding-inline:4px; color:var(--color-dim); font-size:11px; }
.project-empty { padding:8px; }
.port-input { width:84px; min-width:0; height:var(--control-h-sm); padding:4px 8px; font:12px/1.5 var(--font-mono); }
.launch-dialog { gap:12px; overflow-wrap:anywhere; }
.launch-command { padding:10px; background:var(--color-sunken); border-radius:var(--radius-md); font-size:12px; }
.launch-command p { margin-top:4px; }
.actions { justify-content:flex-end; flex-wrap:wrap; }
.actions :deep(button) { height:auto; min-height:var(--control-h-sm); max-width:100%; white-space:normal; overflow-wrap:anywhere; }
.plugins { padding-top:16px; }
.plugins .catalog-heading { margin-bottom:6px; }
.plugin-form { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; padding:10px 0; }
.plugin-form input,.plugin-form [role="combobox"],.plugin-form textarea { min-width:0; padding:6px 8px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); color:var(--color-txt); font:12px/1.4 inherit; }
.plugin-form textarea { grid-column:1/-1; }
.plugin-row { padding:5px 0; font-size:11px; }
.plugin-row .meta { flex:1; overflow-wrap:anywhere; }
@container (max-width:350px) {
  .project-toggle { flex-wrap:wrap; gap:6px; }
  .project-ports,.managed-ports { flex-basis:100%; max-width:calc(100% - 56px); margin-left:56px; justify-content:flex-start; }
  .project-body { padding:8px; }
}
@container (max-width:280px) {
  .project-icon { display:none; }
  .project-ports,.managed-ports { max-width:100%; margin-left:0; }
  .project-toggle { padding:8px 30px 8px 6px; }
  .project-pin { right:3px; top:6px; }
  .script :deep(button) { max-width:100%; white-space:normal; height:auto; min-height:var(--control-h-xs); overflow-wrap:anywhere; }
}
@container (max-width:355px) {
  .script:has(.port-input, .instance-tag) .script-label { flex-basis:100%; }
  .script .port-input { flex:1; max-width:132px; }
}
</style>
