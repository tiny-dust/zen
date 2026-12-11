import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";

import { useManagedServicesStore } from "@/stores/managed-services";
import WorkspaceProjectCatalog from "./WorkspaceProjectCatalog.vue";

let pinia: ReturnType<typeof createPinia>;
afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals(); });

it("shows project ports, expands scripts, and starts a second instance without stopping the first", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const services = useManagedServicesStore();
  const base = { definitionId: "web", workspaceId: "workspace", repositoryPath: "/workspace/web", cwd: "/workspace/web", name: "web dev", command: "pnpm run dev", status: "ready" as const, pids: [1], creatorSessionId: "one", consumers: ["one"], output: "", startedAt: 1, configurationKey: "v1" };
  services.instances = [{ ...base, id: "one", ports: [5173] }, { ...base, id: "two", ports: [5174] }];
  const launchProjectCommand = vi.fn(async () => ({ ok: true, instanceId: "three", ports: [5175], reused: false }));
  vi.stubGlobal("zen", { workspaceManagement: {
    projects: async () => ({ projects: [{ path: "/workspace/web", repositoryPath: "/workspace/web", relativePath: "web", name: "web", pluginId: "vue-vite", language: "TypeScript", framework: "Vue 3 + Vite", icon: "vue", commands: [{ name: "dev", command: "pnpm run dev", port: 5173 }, { name: "preview", command: "pnpm run preview", port: 4173 }, { name: "build", command: "pnpm run build" }, { name: "lint", command: "pnpm run lint" }] }], truncated: false, scannedDirectories: 1 }),
    projectPlugins: async () => [], launchProjectCommand,
    projectOrganization: async () => ({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true }),
    saveProjectOrganization: async (_id: string, organization: unknown) => ({ ok: true, value: organization }),
    onProjectOrganizationChange: () => () => {},
  }, managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: services.instances }) } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace", sessionId: "one" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.text()).toContain(":5173");
  expect(wrapper.text()).toContain(":5174");
  expect(wrapper.findAll('.running-instance')).toHaveLength(2);
  await wrapper.get('[aria-label="展开 其他项目"]').trigger("click");
  await flushPromises();
  expect(wrapper.get('[aria-label="折叠 web"]').attributes("aria-expanded")).toBe("true");
  expect(wrapper.text()).toContain("pnpm run dev");
  expect(wrapper.findAll(".script")).toHaveLength(3);
  await wrapper.findAll("button").find(button => button.text().includes("展开其余 1 个"))!.trigger("click");
  expect(wrapper.findAll(".script")).toHaveLength(4);
  await wrapper.get('[aria-label="折叠 web"]').trigger("click");
  expect(wrapper.find(".script").exists()).toBe(false);
  await wrapper.get('[aria-label="展开 web"]').trigger("click");
  await wrapper.findAll("button").find(button => button.text() === "+ 启动实例")!.trigger("click");
  await flushPromises();
  expect(launchProjectCommand).toHaveBeenCalledWith(expect.objectContaining({ projectPath: "/workspace/web", command: "pnpm run dev", choice: "new-port" }));
  wrapper.unmount();
});

it("shows shared auth in two groups while listing its running process only once", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const services = useManagedServicesStore();
  services.instances = [{ id: "auth-one", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace/auth", cwd: "/workspace/auth", name: "auth dev", command: "pnpm run dev", status: "ready", ports: [3000], pids: [1], creatorSessionId: "one", consumers: ["one", "two"], output: "", startedAt: 1, configurationKey: "v1" }];
  const auth = { path: "/workspace/auth", repositoryPath: "/workspace/auth", relativePath: "auth", name: "auth", pluginId: "vue-vite", language: "TypeScript", framework: "Vue 3 + Vite", icon: "vue", commands: [{ name: "dev", command: "pnpm run dev", port: 3000 }] };
  const organization = { revision: 1, groups: [{ id: "console", name: "Console", projectPaths: ["auth"], pinned: true, collapsed: true }, { id: "conductor", name: "Conductor", projectPaths: ["auth"], pinned: false, collapsed: true }], pinnedProjectPaths: [], otherCollapsed: true };
  vi.stubGlobal("zen", { workspaceManagement: { projects: async () => ({ projects: [auth], truncated: false, scannedDirectories: 1 }), projectPlugins: async () => [], projectOrganization: async () => organization, onProjectOrganizationChange: () => () => {} } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace", sessionId: "two" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.findAll('.running-instance')).toHaveLength(1);
  expect(wrapper.findAll('.project')).toHaveLength(2);
  expect(wrapper.text()).toContain("Console");
  expect(wrapper.text()).toContain("Conductor");
  expect(wrapper.text()).toContain(":3000");
  expect(wrapper.get('[aria-label="折叠 Console"]').attributes("aria-expanded")).toBe("true");
  wrapper.unmount();
});

it("keeps a manually collapsed active group closed after remount", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const services = useManagedServicesStore();
  services.instances = [{ id: "auth-one", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace/auth", cwd: "/workspace/auth", name: "auth dev", command: "pnpm run dev", status: "ready", ports: [3000], pids: [1], creatorSessionId: "one", consumers: ["one"], output: "", startedAt: 1, configurationKey: "v1" }];
  const auth = { path: "/workspace/auth", repositoryPath: "/workspace/auth", relativePath: "auth", name: "auth", pluginId: "vue-vite", language: "TypeScript", framework: "Vue 3 + Vite", icon: "vue", commands: [] };
  let saved = { revision: 0, groups: [{ id: "console", name: "Console", projectPaths: ["auth"], pinned: false, collapsed: true, collapseSetByUser: false }], pinnedProjectPaths: [], otherCollapsed: true };
  vi.stubGlobal("zen", { workspaceManagement: {
    projects: async () => ({ projects: [auth], truncated: false, scannedDirectories: 1 }), projectPlugins: async () => [], projectOrganization: async () => saved,
    saveProjectOrganization: async (_id: string, draft: typeof saved) => { saved = { ...draft, revision: saved.revision + 1 }; return { ok: true, value: saved }; }, onProjectOrganizationChange: () => () => {},
  } });
  const mountCatalog = () => mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace", sessionId: "one" }, global: { plugins: [pinia] } });
  const first = mountCatalog();
  await flushPromises();
  expect(first.get('[aria-label="折叠 Console"]').attributes("aria-expanded")).toBe("true");
  await first.get('[aria-label="折叠 Console"]').trigger("click");
  await flushPromises();
  expect(saved.groups[0]?.collapseSetByUser).toBe(true);
  first.unmount();
  const second = mountCatalog();
  await flushPromises();
  expect(second.get('[aria-label="展开 Console"]').attributes("aria-expanded")).toBe("false");
  second.unmount();
});

it("retries a stale group edit against the latest shared workspace revision", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const initial = { revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true };
  const concurrent = { revision: 1, groups: [{ id: "existing", name: "Existing", projectPaths: [], pinned: false, collapsed: true }], pinnedProjectPaths: [], otherCollapsed: true };
  let current = initial as typeof concurrent;
  const saveProjectOrganization = vi.fn(async (_id: string, draft: typeof concurrent) => {
    if (draft.revision !== current.revision) return { ok: false as const, code: "conflict" as const, error: "已被其他会话修改" };
    current = { ...draft, revision: current.revision + 1 };
    return { ok: true as const, value: current };
  });
  vi.stubGlobal("zen", { workspaceManagement: { projects: async () => ({ projects: [], truncated: false, scannedDirectories: 0 }), projectPlugins: async () => [], projectOrganization: async () => current, saveProjectOrganization, onProjectOrganizationChange: () => () => {} } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  current = concurrent;
  await wrapper.findAll("button").find(button => button.text().includes("新建分组"))!.trigger("click");
  await wrapper.get('[aria-label="新分组名称"]').setValue("New");
  await wrapper.findAll("button").find(button => button.text() === "创建")!.trigger("click");
  await flushPromises();
  expect(saveProjectOrganization).toHaveBeenCalledTimes(2);
  expect(current.groups.map(group => group.name)).toEqual(["Existing", "New"]);
  wrapper.unmount();
});

it("refreshes groups when another window broadcasts a change for this workspace", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  let notify: ((workspaceId: string) => void) | undefined;
  let saved = { revision: 0, groups: [] as Array<{ id: string; name: string; projectPaths: string[]; pinned: boolean; collapsed: boolean }>, pinnedProjectPaths: [], otherCollapsed: true };
  vi.stubGlobal("zen", { workspaceManagement: {
    projects: async () => ({ projects: [], truncated: false, scannedDirectories: 0 }),
    projectPlugins: async () => [], projectOrganization: async () => saved,
    onProjectOrganizationChange: (handler: (workspaceId: string) => void) => { notify = handler; return () => { notify = undefined; }; },
  } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  saved = { ...saved, revision: 1, groups: [{ id: "auth", name: "Auth", projectPaths: [], pinned: false, collapsed: true }] };
  notify?.("another");
  await flushPromises();
  expect(wrapper.text()).not.toContain("Auth");
  notify?.("workspace");
  await flushPromises();
  expect(wrapper.text()).toContain("Auth");
  wrapper.unmount();
  expect(notify).toBeUndefined();
});

it("ignores an old scan when the panel switches workspaces", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  let finishFirst: ((value: { projects: Array<{ path: string; repositoryPath: string; relativePath: string; name: string; pluginId: string; language: string; framework: string; icon: "code"; commands: never[] }>; truncated: false; scannedDirectories: number }) => void) | undefined;
  const project = (id: string) => ({ path: `/${id}/web`, repositoryPath: `/${id}/web`, relativePath: "web", name: id, pluginId: "node", language: "JavaScript", framework: "Node", icon: "code" as const, commands: [] });
  vi.stubGlobal("zen", { workspaceManagement: {
    projects: (id: string) => id === "first" ? new Promise(resolve => { finishFirst = resolve; }) : Promise.resolve({ projects: [project("second")], truncated: false, scannedDirectories: 1 }),
    projectPlugins: async () => [], projectOrganization: async () => ({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: false }), onProjectOrganizationChange: () => () => {},
  } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "first" }, global: { plugins: [pinia] } });
  await wrapper.setProps({ workspaceId: "second" });
  await flushPromises();
  finishFirst?.({ projects: [project("first")], truncated: false, scannedDirectories: 1 });
  await flushPromises();
  expect(wrapper.text()).toContain("second");
  expect(wrapper.text()).not.toContain("first");
  expect(wrapper.text()).not.toContain("正在扫描项目");
  wrapper.unmount();
});

it("creates a shared workspace group, assigns a project, and pins it without sending Vue proxies over IPC", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const auth = { path: "/workspace/auth", repositoryPath: "/workspace/auth", relativePath: "auth", name: "auth", pluginId: "vue-vite", language: "TypeScript", framework: "Vue 3 + Vite", icon: "vue", commands: [] };
  let saved = { revision: 0, groups: [] as Array<{ id: string; name: string; projectPaths: string[]; pinned: boolean; collapsed: boolean }>, pinnedProjectPaths: [] as string[], otherCollapsed: true };
  const saveProjectOrganization = vi.fn(async (_id: string, draft: typeof saved) => {
    expect(Object.getPrototypeOf(draft)).toBe(Object.prototype);
    saved = { ...draft, revision: saved.revision + 1 };
    return { ok: true as const, value: saved };
  });
  vi.stubGlobal("zen", { workspaceManagement: { projects: async () => ({ projects: [auth], truncated: false, scannedDirectories: 1 }), projectPlugins: async () => [], projectOrganization: async () => saved, saveProjectOrganization, onProjectOrganizationChange: () => () => {} } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace", sessionId: "one" }, global: { plugins: [pinia] } });
  await flushPromises();
  await wrapper.get('[aria-label="展开 其他项目"]').trigger("click");
  await wrapper.findAll("button").find(button => button.text().includes("新建分组"))!.trigger("click");
  await wrapper.get('[aria-label="新分组名称"]').setValue("Console + Auth");
  await wrapper.findAll("button").find(button => button.text() === "创建")!.trigger("click");
  await flushPromises();
  expect(saved.groups[0]?.name).toBe("Console + Auth");
  await wrapper.findAll("button").find(button => button.text() === "管理项目")!.trigger("click");
  await wrapper.get('[aria-label="Console + Auth 的项目"] input[type="checkbox"]').setValue(true);
  await flushPromises();
  expect(saved.groups[0]?.projectPaths).toEqual(["auth"]);
  expect(wrapper.findAll(".project")).toHaveLength(1);
  await wrapper.get('[aria-label="置顶项目 auth"]').trigger("click");
  await flushPromises();
  expect(saved.pinnedProjectPaths).toEqual(["auth"]);
  expect(saveProjectOrganization).toHaveBeenCalledTimes(4);
  wrapper.unmount();
});
