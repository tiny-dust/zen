import { ipcRenderer } from "electron";
import type {
  WorkspaceActionResult,
  ManagedServicesApi,
  ManagedServiceInstance,
  SessionRepositoryAction,
  SessionRepositoryActionResult,
  SessionRepositoryChange,
  WorkspaceProjectScan,
  WorkspaceReconnectResult,
  WorkspaceLocalService,
  WorkspaceLocalServiceLog,
  WorkspaceProjectPlugin,
  WorkspaceProjectLaunchRequest,
  WorkspaceProjectLaunchResult,
  WorkspaceProjectOrganization,
  SaveProjectOrganizationResult,
} from "@vela/shared";

export const workspaceManagementApi = {
  workspaceManagement: {
    directory: (id: string): Promise<string> => ipcRenderer.invoke("workspace-management:directory", id),
    reconnect: (id: string, expectedPath: string): Promise<WorkspaceReconnectResult> =>
      ipcRenderer.invoke("workspace-management:reconnect", id, expectedPath),
    projectOrganization: (id: string): Promise<WorkspaceProjectOrganization> => ipcRenderer.invoke("workspace-management:project-organization", id),
    saveProjectOrganization: (id: string, organization: WorkspaceProjectOrganization): Promise<SaveProjectOrganizationResult> => ipcRenderer.invoke("workspace-management:save-project-organization", id, organization),
    onProjectOrganizationChange(handler: (workspaceId: string) => void) {
      const listener = (_event: Electron.IpcRendererEvent, workspaceId: string) => handler(workspaceId);
      ipcRenderer.on("workspace-management:project-organization-changed", listener);
      return () => ipcRenderer.removeListener("workspace-management:project-organization-changed", listener);
    },
    launchProjectCommand: (request: WorkspaceProjectLaunchRequest): Promise<WorkspaceProjectLaunchResult> => ipcRenderer.invoke("workspace-management:launch-project-command", request),
    projects: (id: string): Promise<WorkspaceProjectScan> => ipcRenderer.invoke("workspace-management:projects", id),
    localServices: (id: string): Promise<WorkspaceLocalService[]> => ipcRenderer.invoke("workspace-management:local-services", id),
    localServiceLogs: (id: string, projectPath: string, pid: number): Promise<WorkspaceLocalServiceLog> =>
      ipcRenderer.invoke("workspace-management:local-service-logs", id, projectPath, pid),
    projectPlugins: (): Promise<WorkspaceProjectPlugin[]> => ipcRenderer.invoke("workspace-management:project-plugins"),
    installProjectPlugin: (plugin: WorkspaceProjectPlugin): Promise<WorkspaceActionResult> => ipcRenderer.invoke("workspace-management:install-project-plugin", plugin),
    removeProjectPlugin: (id: string): Promise<WorkspaceActionResult> => ipcRenderer.invoke("workspace-management:remove-project-plugin", id),
    sessionChanges: (id: string, sessionId: string): Promise<SessionRepositoryChange[]> =>
      ipcRenderer.invoke("workspace-management:session-changes", id, sessionId),
    sessionAction: (request: SessionRepositoryAction): Promise<SessionRepositoryActionResult> =>
      ipcRenderer.invoke("workspace-management:session-action", request),
    removeWorkcopy: (
      id: string,
      sessionId: string,
    ): Promise<WorkspaceActionResult> =>
      ipcRenderer.invoke("workspace-management:remove-workcopy", id, sessionId),
    release: (
      id: string,
      ownerId: string,
      path?: string,
    ): Promise<WorkspaceActionResult> =>
      ipcRenderer.invoke("workspace-management:release", id, ownerId, path),
    checkout: (
      id: string,
      path: string,
      branch: string,
    ): Promise<WorkspaceActionResult> =>
      ipcRenderer.invoke("workspace-management:checkout", id, path, branch),
    createWorkcopy: (
      id: string,
      sessionId: string,
      paths: string[],
    ): Promise<WorkspaceActionResult> =>
      ipcRenderer.invoke(
        "workspace-management:create-workcopy",
        id,
        sessionId,
        paths,
      ),
  },
  managedServices: {
    terminal: request => ipcRenderer.invoke("managed-services:terminal", request),
    acknowledge: (request) =>
      ipcRenderer.invoke("managed-services:acknowledge", request),
    definitions: (scope) =>
      ipcRenderer.invoke("managed-services:definitions", scope),
    list: (scope) => ipcRenderer.invoke("managed-services:list", scope),
    save: (definition) =>
      ipcRenderer.invoke("managed-services:save", definition),
    remove: (id) => ipcRenderer.invoke("managed-services:remove", id),
    acquire: (request) =>
      ipcRenderer.invoke("managed-services:acquire", request),
    release: (request) =>
      ipcRenderer.invoke("managed-services:release", request),
    restart: ({ instanceId, sessionId, workspaceId, force }) =>
      ipcRenderer.invoke("managed-services:restart", { instanceId, sessionId, workspaceId, force }),
    stop: ({ instanceId, sessionId, workspaceId, cancelStartupOnly, force }) =>
      ipcRenderer.invoke("managed-services:stop", { instanceId, sessionId, workspaceId, cancelStartupOnly, force }),
    protect: (request) => ipcRenderer.invoke("managed-services:protect", request),
    renewValidation: (request) => ipcRenderer.invoke("managed-services:renew-validation", request),
    releaseValidation: (request) => ipcRenderer.invoke("managed-services:release-validation", request),
    onChange(handler) {
      const listener = (
        _event: Electron.IpcRendererEvent,
        items: ManagedServiceInstance[],
      ) => handler(items);
      ipcRenderer.on("managed-services:changed", listener);
      return () =>
        ipcRenderer.removeListener("managed-services:changed", listener);
    },
  } satisfies ManagedServicesApi,
};
