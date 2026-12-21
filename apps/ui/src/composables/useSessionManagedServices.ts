import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";

import type { Ref } from "vue";
import type { AgentServiceInfo, ManagedServiceInstance } from "@vela/shared";

import { toast } from "@/components/ui/toast";
import { managedServiceSessionConsumers, serviceCanStop, visibleManagedServiceInstances } from "@/lib/managed-services";
import { useAgentServicesStore } from "@/stores/agent-services";
import { useChatStore } from "@/stores/chat";
import { useManagedServicesStore } from "@/stores/managed-services";

type ManagedAction = "stop" | "restart" | "acknowledge" | "dismiss" | "cancelStartup";
type Request = { action: Exclude<ManagedAction, "dismiss">; item: ManagedServiceInstance }
  | { action: "dismiss"; item: ManagedServiceInstance; completedIds: string[] }
  | { action: "terminal"; item: AgentServiceInfo };

/** The session card and right panel share snapshots and locks, but not open dialogs. */
export function useSessionManagedServices(terminals: Readonly<Ref<AgentServiceInfo[]>>) {
  const chat = useChatStore();
  const managed = useManagedServicesStore();
  const services = useAgentServicesStore();
  const { t } = useI18n();
  const request = shallowRef<(Request & { force?: boolean }) | null>(null);
  const loading = ref(false);
  const listError = ref("");
  const managedItems = computed(() => visibleManagedServiceInstances(managed.instancesForWorkspace(chat.sessionWorkspaceId || "")));
  const error = computed(() => [...new Set([services.error, listError.value].filter(Boolean))].join("\n"));

  let revision = 0;
  async function reload() {
    const id = chat.sessionWorkspaceId;
    const version = ++revision;
    listError.value = "";
    loading.value = !!id && !!window.vela?.managedServices;
    if (!loading.value) return;
    managed.bindEvents();
    const message = await managed.load(id, { select: false });
    if (version !== revision) return;
    listError.value = message ?? "";
    loading.value = false;
  }
  async function refresh() {
    if (loading.value) return;
    await Promise.all([services.refresh(), reload()]);
  }
  watch(() => chat.sessionWorkspaceId, reload, { immediate: true });
  watch(() => chat.sessionId, () => { request.value = null; }, { flush: "sync" });
  watch(() => chat.sessionWorkspaceId, () => { request.value = null; }, { flush: "sync" });
  watch(managedItems, () => { listError.value = ""; }, { flush: "sync" });
  onScopeDispose(() => { revision++; request.value = null; });

  function actionFor(item: ManagedServiceInstance): ManagedAction | undefined {
    if (managed.canDismiss(item)) return "dismiss";
    if (item.ownership !== "external") {
      if (item.status === "unknown") return "acknowledge";
      if (item.status === "starting" && item.creatorSessionId === chat.sessionId) return "cancelStartup";
    }
    if (serviceCanStop(item)) return "stop";
  }

  function canAct(item: ManagedServiceInstance, action = actionFor(item)) {
    if (!action || managed.protectedByOther(item, chat.sessionId)) return false;
    if (action === "cancelStartup") return !managed.cancelling.has(item.id) && actionFor(item) === action;
    if (managed.instancePending(item) || (!chat.sessionId && action !== "dismiss")) return false;
    if (action === "restart") return (item.ownership !== "external" || item.controllable === true)
      && ["ready", "unhealthy", "exited", "failed"].includes(item.status);
    return actionFor(item) === action;
  }

  function ask(item: ManagedServiceInstance, action = actionFor(item)) {
    if (!action || !canAct(item, action)) return;
    request.value = action === "dismiss"
      ? { action, item: { ...item }, completedIds: managed.completedIdsFor(item) }
      : { action, item: { ...item } };
  }
  function askTerminal(item: AgentServiceInfo) {
    if (!services.killingIds[item.id]) request.value = { action: "terminal", item: { ...item } };
  }
  function actionLabel(item: ManagedServiceInstance) {
    const action = actionFor(item);
    return action === "dismiss" ? t("shell.removeProcess", { name: item.name }) : t(`workspaceManagement.${action}`);
  }
  const pending = computed(() => {
    const target = request.value;
    if (!target) return false;
    if (target.action === "terminal") return !!services.killingIds[target.item.id];
    return target.action === "cancelStartup" ? managed.cancelling.has(target.item.id) : managed.instancePending(target.item);
  });
  const dialog = computed(() => {
    const target = request.value;
    if (!target) return null;
    const name = target.action === "terminal" ? target.item.label : target.item.name;
    const identity = `${name} · ${target.item.cwd}`;
    if (target.force) return {
      title: t("shell.forceStopTitle"), confirmLabel: t("shell.forceStop"), description: t("shell.forceStopDescription", { name: identity }),
    };
    if (target.action === "terminal") return {
      title: t("shell.closeService", { name }), confirmLabel: t("workspaceManagement.stop"), description: `${t("shell.closeServiceTitle")} · ${target.item.cwd}`,
    };
    if (target.action === "dismiss") return {
      title: t("shell.removeProcess", { name }), confirmLabel: t("common.delete"),
      description: t("shell.removeServiceHistory", { count: target.completedIds.length, cwd: target.item.cwd }),
    };
    if (target.action === "cancelStartup") return {
      title: t("workspaceManagement.cancelStartup"), confirmLabel: t("workspaceManagement.cancelStartup"), description: identity,
    };
    const description = target.action === "restart" && target.item.ownership === "external" ? "restartExternal" : target.action;
    return {
      title: t(`workspaceManagement.${target.action}Title`), confirmLabel: t(`workspaceManagement.${target.action}`),
      description: t(`workspaceManagement.${description}Description`, { name: identity, command: target.item.command, n: managedServiceSessionConsumers(target.item).length }),
    };
  });

  function valid(target: Request) {
    const same = (item: AgentServiceInfo | ManagedServiceInstance) => item.id === target.item.id && item.startedAt === target.item.startedAt;
    if (target.action === "terminal") return terminals.value.some(item => same(item) && item.sessionId === target.item.sessionId);
    const current = managedItems.value.find(same);
    return !!current && current.workspaceId === target.item.workspaceId && canAct(current, target.action);
  }
  async function confirm() {
    const target = request.value;
    if (!target || pending.value) return;
    if (!valid(target)) {
      request.value = null;
      toast.info(t("workspaceManagement.serviceChanged"));
      return;
    }
    const { id } = target.item;
    let timedOut = false;
    let stopped = false;
    switch (target.action) {
      case "terminal": {
        const result = target.force ? await services.kill(id, true) : await services.kill(id);
        stopped = result.ok;
        timedOut = !result.ok && !!result.error?.includes("[stop-timeout]");
        break;
      }
      case "stop":
        stopped = await managed.stop(id, chat.sessionId, target.force, () => { timedOut = true; });
        break;
      case "cancelStartup": {
        const message = await managed.cancelStartup(target.item, chat.sessionId);
        managed.actionErrors[id] = message || "";
        if (request.value === target) await reload();
        break;
      }
      case "restart": await managed.restart(id, chat.sessionId); break;
      case "acknowledge": await managed.acknowledge(id); break;
      case "dismiss": {
        const removed = await managed.dismiss(target.item, target.completedIds);
        if (request.value !== target) return;
        if (removed) toast.ok(t("shell.processRemoved"));
        else toast.err(managed.actionErrors[id] || t("shell.removeServiceFailed"));
        break;
      }
    }
    if (request.value !== target) return;
    request.value = null;
    if (timedOut && !target.force) {
      if (!error.value && valid(target)) request.value = { ...target, force: true };
      else if (!error.value) toast.info(t("workspaceManagement.serviceChanged"));
    } else if (stopped && !error.value) {
      toast.ok(t("shell.serviceStopped", { name: target.action === "terminal" ? target.item.label : target.item.name }));
    }
  }
  function close(open: boolean) { if (!open) request.value = null; }
  return { managedItems, loading, error, refresh, canAct, actionFor, actionLabel, ask, askTerminal, pending, dialog, confirm, close };
}
