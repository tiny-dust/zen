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
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({ projects: [{ path: "/workspace/web", repositoryPath: "/workspace/web", relativePath: "web", name: "web", pluginId: "vue-vite", language: "TypeScript", framework: "Vue 3 + Vite", icon: "vue", commands: [{ name: "dev", command: "pnpm run dev", port: 5173 }, { name: "preview", command: "pnpm run preview", port: 4173 }, { name: "build", command: "pnpm run build" }, { name: "lint", command: "pnpm run lint" }] }], truncated: false, scannedDirectories: 1 }),
    projectPlugins: async () => [], launchProjectCommand,
    projectOrganization: async () => ({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true }),
    saveProjectOrganization: async (_id: string, organization: unknown) => ({ ok: true, value: organization }),
    onProjectOrganizationChange: () => () => {},
  }, managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: services.instances }) } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.text()).toContain(":5173");
  expect(wrapper.text()).toContain(":5174");
  expect(wrapper.find(".running-services").exists()).toBe(false);
  expect(wrapper.findAll(".project-active")).toHaveLength(1);
  expect(wrapper.get(".project-toggle").text()).toContain("运行中");
  expect(wrapper.get(".project-toggle").findAll(".port-tag")).toHaveLength(2);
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
  services.instances = [];
  await services.load("workspace", { select: false });
  await flushPromises();
  expect(wrapper.get(".project-toggle").text()).toContain("未启动");
  expect(wrapper.get(".project-toggle").attributes("aria-description")).toContain("未启动");
  wrapper.unmount();
});

it("highlights an explicitly shared app in both assigned groups without adding a separate running list", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const services = useManagedServicesStore();
  services.instances = [{ id: "auth-one", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace/auth", cwd: "/workspace/auth", name: "auth dev", command: "pnpm run dev", status: "ready", ports: [3000], pids: [1], creatorSessionId: "one", consumers: ["one", "two"], output: "", startedAt: 1, configurationKey: "v1" }];
  const auth = { path: "/workspace/auth", repositoryPath: "/workspace/auth", relativePath: "auth", name: "auth", pluginId: "vue-vite", language: "TypeScript", framework: "Vue 3 + Vite", icon: "vue", commands: [{ name: "dev", command: "pnpm run dev", port: 3000 }] };
  const organization = { revision: 1, groups: [{ id: "console", name: "Console", projectPaths: ["auth"], pinned: true, collapsed: true }, { id: "conductor", name: "Conductor", projectPaths: ["auth"], pinned: false, collapsed: true }], pinnedProjectPaths: [], otherCollapsed: true };
  vi.stubGlobal("vela", { workspaceManagement: { projects: async () => ({ projects: [auth], truncated: false, scannedDirectories: 1 }), projectPlugins: async () => [], projectOrganization: async () => organization, onProjectOrganizationChange: () => () => {} } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace", sessionId: "two" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.find(".running-instance").exists()).toBe(false);
  expect(wrapper.findAll(".project-active")).toHaveLength(2);
  expect(wrapper.findAll(".project-toggle .port-tag").map(tag => tag.text())).toEqual([":3000", ":3000"]);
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
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({ projects: [auth], truncated: false, scannedDirectories: 1 }), projectPlugins: async () => [], projectOrganization: async () => saved,
    saveProjectOrganization: async (_id: string, draft: typeof saved) => { saved = { ...draft, revision: saved.revision + 1 }; return { ok: true, value: saved }; }, onProjectOrganizationChange: () => () => {},
  } });
  const mountCatalog = () => mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace" }, global: { plugins: [pinia] } });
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
  vi.stubGlobal("vela", { workspaceManagement: { projects: async () => ({ projects: [], truncated: false, scannedDirectories: 0 }), projectPlugins: async () => [], projectOrganization: async () => current, saveProjectOrganization, onProjectOrganizationChange: () => () => {} } });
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
  vi.stubGlobal("vela", { workspaceManagement: {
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
  vi.stubGlobal("vela", { workspaceManagement: {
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

it("drops an old workspace's listener response and never revives a stopped managed listener", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const services = useManagedServicesStore();
  const auth = { path: "/workspace/auth", repositoryPath: "/workspace/auth", relativePath: "auth", name: "auth", pluginId: "spring-maven", language: "Java", framework: "Spring", icon: "spring", commands: [] };
  const local = { projectPath: auth.path, ports: [8893], pids: [101] };
  let finish!: (items: unknown[]) => void;
  const localServices = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue([local]);
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({ projects: [auth], truncated: false, scannedDirectories: 1 }), projectPlugins: async () => [], localServices,
    projectOrganization: async () => ({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: false }),
  } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "first" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.get(".project-ports").text()).toContain("检测中");
  await wrapper.setProps({ workspaceId: "second" });
  await flushPromises();
  expect(localServices).toHaveBeenLastCalledWith("second");
  finish([{ ...local, ports: [8894] }]); await flushPromises();
  expect(wrapper.get(".project-active .project-toggle").text()).toContain(":8893");
  expect(wrapper.text()).not.toContain(":8894");
  const managed = { id: "auth", definitionId: "auth", workspaceId: "second", repositoryPath: auth.path, cwd: auth.path,
    command: "mvn spring-boot:run", name: "Auth", status: "ready" as const, ports: [8893], pids: [101],
    creatorSessionId: "one", consumers: ["one"], output: "", startedAt: 1, configurationKey: "v1" };
  services.instances = [managed]; await flushPromises();
  expect(wrapper.findAll(".project-active .port-tag")).toHaveLength(1);
  expect(wrapper.get(".project-toggle").text()).toContain("运行中");
  services.instances = [{ ...managed, status: "exited" }]; await flushPromises();
  expect(wrapper.find(".project-active").exists()).toBe(false);
  expect(wrapper.text()).not.toContain("本机运行");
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
  vi.stubGlobal("vela", { workspaceManagement: { projects: async () => ({ projects: [auth], truncated: false, scannedDirectories: 1 }), projectPlugins: async () => [], projectOrganization: async () => saved, saveProjectOrganization, onProjectOrganizationChange: () => () => {} } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  await wrapper.get('[aria-label="展开 其他项目"]').trigger("click");
  await wrapper.findAll("button").find(button => button.text().includes("新建分组"))!.trigger("click");
  await wrapper.get('[aria-label="新分组名称"]').setValue("Console + Auth");
  await wrapper.findAll("button").find(button => button.text() === "创建")!.trigger("click");
  await flushPromises();
  expect(saved.groups[0]?.name).toBe("Console + Auth");
  await wrapper.findAll("button").find(button => button.text() === "管理项目")!.trigger("click");
  await wrapper.get('[aria-label="Console + Auth 的项目"] [role="checkbox"]').trigger("click");
  await flushPromises();
  expect(saved.groups[0]?.projectPaths).toEqual(["auth"]);
  expect(wrapper.findAll(".project")).toHaveLength(1);
  await wrapper.get('[aria-label="置顶项目 auth"]').trigger("click");
  await flushPromises();
  expect(saved.pinnedProjectPaths).toEqual(["auth"]);
  expect(saveProjectOrganization).toHaveBeenCalledTimes(4);
  wrapper.unmount();
});

async function launchCatalog(launchProjectCommand: ReturnType<typeof vi.fn>, withPreview = false) {
  pinia = createPinia();
  setActivePinia(pinia);
  const project = {
    path: "/workspace/web", repositoryPath: "/workspace/web", relativePath: "web", name: "web",
    pluginId: "vue-vite", language: "TypeScript", framework: "Vite", icon: "vue",
    commands: [{ name: "dev", command: "pnpm run dev", script: "vite", port: 5173 },
      ...(withPreview ? [{ name: "preview", command: "pnpm run preview", port: 4173 }] : [])],
  };
  vi.stubGlobal("vela", {
    workspaceManagement: {
      projects: async () => ({ projects: [project], truncated: false, scannedDirectories: 1 }),
      projectOrganization: async () => ({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: false }),
      projectPlugins: async () => [], launchProjectCommand,
    },
    managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: [] }) },
  });
  const wrapper = mount(WorkspaceProjectCatalog, {
    props: { workspaceId: "workspace" }, global: { plugins: [pinia] },
  });
  await flushPromises();
  return wrapper;
}

it("validates a typed listener, starts once and shows failures directly on the script that can be retried", async () => {
  let fail!: (result: unknown) => void;
  const launch = vi.fn().mockReturnValueOnce(new Promise(resolve => { fail = resolve; }))
    .mockRejectedValueOnce(new Error("Connection lost"));
  const wrapper = await launchCatalog(launch);
  const port = wrapper.get(".port-input");
  await port.setValue("65536");
  await wrapper.get(".script-start").trigger("click");
  expect(launch).not.toHaveBeenCalled();
  expect(wrapper.get(".script [role=alert]").text()).toContain("65535");
  await port.setValue("5252");
  const button = wrapper.get(".script-start");
  await Promise.all([button.trigger("click"), button.trigger("click")]);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenCalledWith({ workspaceId: "workspace", projectPath: "/workspace/web", command: "pnpm run dev", portOverride: 5252 });
  expect(wrapper.get(".script [role=status]").text()).toContain("启动中");
  fail({ ok: false, code: "conflict", error: "Address in use" });
  await flushPromises();
  expect(wrapper.get(".script [role=alert]").text()).toBe("Address in use");
  await wrapper.get(".script-start").trigger("click");
  await flushPromises();
  expect(wrapper.get(".script [role=alert]").text()).toBe("Connection lost");
  expect(wrapper.get(".script-start").attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});

it("drops stale failures when the workspace changes during launch", async () => {
  let finish!: (result: unknown) => void;
  const launch = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const wrapper = await launchCatalog(launch);
  await wrapper.get(".script-start").trigger("click");
  await wrapper.setProps({ workspaceId: "two" });
  finish({ ok: false, code: "conflict", error: "Old session" });
  await flushPromises();
  expect(document.body.textContent).not.toContain("Old session");
  expect(wrapper.get(".script-start").attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});

it("recognizes portless processes and never offers to stop an unverified external listener", async () => {
  const wrapper = await launchCatalog(vi.fn());
  useManagedServicesStore().instances = [{
    id: "external", workspaceId: "workspace", definitionId: "dev", cwd: "/workspace/web", repositoryPath: "/workspace/web",
    name: "web", command: "pnpm run dev", status: "ready", ports: [], pids: [], consumers: ["one"], ownership: "external",
    creatorSessionId: "one", output: "", startedAt: 1, configurationKey: "v1",
  }];
  await flushPromises();
  expect(wrapper.get(".project-toggle").text()).toContain("运行中");
  expect(wrapper.find(".instance-tag .script-stop").exists()).toBe(false);
  wrapper.unmount();
});

it("keeps pins first, highlights local apps in place and remembers collapsing the other projects section", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const projects = ["auth", "docs", "z-console"].map(name => ({
    path: "/workspace/" + name, relativePath: name, repositoryPath: "/workspace", name,
    pluginId: "node", language: "JavaScript", framework: "Node", icon: "node", commands: [],
  }));
  let saved = { revision: 0, groups: [], pinnedProjectPaths: ["docs"], otherCollapsed: true };
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({ projects, truncated: false, scannedDirectories: 3 }), projectPlugins: async () => [],
    localServices: async () => [{ projectPath: "/workspace/z-console", ports: [10003], pids: [200] }],
    projectOrganization: async () => saved,
    saveProjectOrganization: async (_id: string, value: typeof saved) => {
      saved = { ...value, revision: saved.revision + 1 };
      return { ok: true, value: saved };
    },
  } });
  const render = () => mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace" }, global: { plugins: [pinia] } });
  const wrapper = render(); await flushPromises();
  expect(wrapper.findAll(".project-heading strong").map(name => name.text())).toEqual(["docs", "auth", "z-console"]);
  expect(wrapper.get(".project-active .project-toggle").text()).toContain("本机运行");
  expect(wrapper.get(".project-active .port-tag").text()).toBe(":10003");
  await wrapper.get('[aria-label="折叠 其他项目"]').trigger("click");
  await flushPromises();
  expect(saved).toMatchObject({ otherCollapsed: true, otherCollapseSetByUser: true });
  wrapper.unmount();
  const next = render(); await flushPromises();
  expect(next.find(".project").exists()).toBe(false);
  expect(next.get(".section-running").text()).toContain("运行中 1");
  next.unmount();
});

it("does not mark an unhealthy managed port as a running application", async () => {
  const wrapper = await launchCatalog(vi.fn());
  useManagedServicesStore().instances = [{
    id: "instance", workspaceId: "workspace", definitionId: "dev", cwd: "/workspace/web", repositoryPath: "/workspace/web",
    name: "web", command: "pnpm run dev", status: "unhealthy", ports: [5173], pids: [], consumers: ["one"],
    creatorSessionId: "one", output: "", startedAt: 1, configurationKey: "v1",
  }];
  await flushPromises();
  expect(wrapper.find(".project-active").exists()).toBe(false);
  expect(wrapper.get(".project-toggle").text()).toContain("健康异常");
  expect(wrapper.get(".project-toggle").text()).toContain(":5173");
  wrapper.unmount();
});

it("nests detected projects and intermediate Git roots, highlights only their live branch and respects a manual collapse", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const project = (path: string) => ({
    path: "/work/" + path, relativePath: path, name: path.split("/").at(-1), repositoryPath: "/work/" + path,
    pluginId: "node", language: "JavaScript", framework: "Node", icon: "node", commands: [],
  });
  const projects = ["repo-next", "repo", "repo/packages/tools/auth", "repo/packages/tools/console"].map(project);
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({ projects, truncated: false, scannedDirectories: 10,
      repositoryPaths: ["/work/repo", "/work/repo/packages/tools", "/work/unused"] }),
    projectPlugins: async () => [],
    localServices: async () => [{ projectPath: projects[2]!.path, ports: [8000], pids: [123] }],
  } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace", workspaceRoot: "/work" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.findAll(".section-projects > li")).toHaveLength(2);
  expect(wrapper.findAll(".project-live-branch")).toHaveLength(2);
  expect(wrapper.get(".project-children .project-children .project-active").text()).toContain("auth");
  expect(wrapper.get(".project-repo").text()).toContain("tools");
  expect(wrapper.get('[aria-label="展开 auth"]').text()).toContain(":8000");
  expect(wrapper.find(".log-toggle").exists()).toBe(false);
  await wrapper.get('[aria-label="展开 auth"]').trigger("click");
  expect(wrapper.find(".log-toggle").exists()).toBe(true);
  expect(wrapper.text()).not.toContain("unused");
  expect(wrapper.findAll(".project-active")).toHaveLength(1);
  await wrapper.get('[aria-label="折叠 tools"]').trigger("click");
  expect(wrapper.get('[aria-label="展开 tools"]').text()).toContain("1 个子项目运行中");
  expect(wrapper.find(".project-active").exists()).toBe(false);
  await wrapper.vm.load();
  await flushPromises();
  expect(wrapper.find(".project-active").exists()).toBe(false);
  await wrapper.get('[aria-label="展开 tools"]').trigger("click");
  expect(wrapper.get(".project-active .port-tag").text()).toBe(":8000");
  wrapper.unmount();
});

it("groups a managed-only service under the matching Windows checkout and loads its catalog sibling's logs on demand", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const workspaceRoot = "C:\\Work";
  const path = workspaceRoot + "\\api\\frontend";
  const cwd = "c:\\work\\api\\workers";
  useManagedServicesStore().instances = [{
    id: "worker", workspaceId: "workspace", definitionId: "worker", cwd, repositoryPath: workspaceRoot + "\\api",
    name: "worker", command: "node worker.js", status: "ready", ports: [1000], pids: [1], consumers: ["s"],
    creatorSessionId: "s", output: "ready", startedAt: 1, configurationKey: "v1",
  }];
  const localServiceLogs = vi.fn().mockResolvedValueOnce({ source: "file", text: "frontend ready" })
    .mockResolvedValueOnce({ source: "file", text: "" }).mockResolvedValueOnce({ source: "unavailable", text: "" });
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({ projects: [{ path, relativePath: "api\\frontend", name: "frontend", pluginId: "node",
      language: "JavaScript", framework: "Node", icon: "node", commands: [], repositoryPath: workspaceRoot + "\\api" }],
      truncated: false, scannedDirectories: 4, repositoryPaths: [workspaceRoot + "\\api"] }),
    projectPlugins: async () => [], localServiceLogs,
    localServices: async () => [{ projectPath: path, ports: [5173], pids: [222] }],
  } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace", workspaceRoot }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.get(".project-repo").text()).toContain("2 个子项目运行中");
  expect(wrapper.findAll(".project-children .project-active")).toHaveLength(2);
  expect(localServiceLogs).not.toHaveBeenCalled();
  await wrapper.get('[aria-label="展开 frontend"]').trigger("click");
  await wrapper.get(".log-toggle").trigger("click"); await flushPromises();
  expect(localServiceLogs).toHaveBeenCalledWith("workspace", path, 222);
  expect(wrapper.get("pre").text()).toBe("frontend ready");
  await wrapper.get('[aria-label="刷新启动日志"]').trigger("click"); await flushPromises();
  expect(wrapper.get("pre").text()).toBe("暂无输出");
  await wrapper.get('[aria-label="刷新启动日志"]').trigger("click"); await flushPromises();
  expect(wrapper.text()).toContain("请查看启动服务的原终端");
  expect(wrapper.find("pre").exists()).toBe(false);
  wrapper.unmount();
});

it("uses a Vela terminal's live output for a matching PID without requesting a file log", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const { useAgentServicesStore } = await import("@/stores/agent-services");
  const terminal = useAgentServicesStore();
  const cwd = "/w/docs";
  terminal.items = [{ id: "a", sessionId: "one", cwd, startedAt: 1, command: "pnpm dev", label: "Docs", pids: [22], output: "ready" }];
  const localServiceLogs = vi.fn();
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({ projects: [{ path: cwd, name: "docs", relativePath: "docs", repositoryPath: cwd,
      language: "JavaScript", framework: "Node", icon: "node", commands: [] }], truncated: false, scannedDirectories: 1 }),
    projectPlugins: async () => [], localServiceLogs,
    localServices: async () => [{ projectPath: cwd, ports: [8000], pids: [22] }],
  } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "w", workspaceRoot: "/w", sessionIds: ["one"] }, global: { plugins: [pinia] } });
  await flushPromises();
  await wrapper.get(".log-toggle").trigger("click");
  expect(wrapper.get("pre").text()).toBe("ready");
  terminal.items[0]!.output = "running";
  await flushPromises();
  expect(wrapper.get("pre").text()).toBe("running");
  expect(localServiceLogs).not.toHaveBeenCalled();
  wrapper.unmount();
});

it.each(["取消", "保留主服务并启动", "关闭主服务并启动", "停止失败", "实例已更换"])(
  "groups inactive copies and rechecks the primary before handover · %s", async decision => {
    pinia = createPinia();
    setActivePinia(pinia);
    const services = useManagedServicesStore();
    const path = "/tars/console";
    const copy = "/tars/.qa217-fixes/manual/ui";
    const command = { command: "npm run dev", name: "dev", port: 10003, script: "vite" };
    const project = { name: "console", pluginId: "vue-vite", path, repositoryPath: path, relativePath: "console", commands: [command] };
    const instance = { id: "primary", workspaceId: "w", cwd: path, command: command.command, status: "ready" as const,
      ports: [10003], definitionId: "def", repositoryPath: path, name: "console", creatorSessionId: "another",
      pids: [120], consumers: [], output: "", startedAt: 10, configurationKey: "v1" };
    services.instances = [instance];
    const stop = vi.fn(async () => decision === "停止失败" ? { ok: false, error: "busy" } : { ok: true });
    const launch = vi.fn(async () => ({ ok: true, instanceId: "copy", reused: false }));
    vi.stubGlobal("vela", {
      managedServices: { stop, list: async () => ({ ok: true, value: [] }), definitions: async () => ({ ok: true, value: [] }) },
      workspaceManagement: {
        projects: async () => ({ projects: [project, { ...project, path: copy, relativePath: copy.slice(6), repositoryPath: copy }],
          serviceCheckouts: [{ projectPath: path, path: copy, root: copy }] }),
        projectOrganization: async () => ({ revision: 1, groups: [], otherCollapsed: false, pinnedProjectPaths: [] }),
        projectPlugins: async () => [], launchProjectCommand: launch,
      },
    });
    const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "w", workspaceRoot: "/tars" }, global: { plugins: [pinia] } });
    await flushPromises();
    expect(wrapper.findAll(".project")).toHaveLength(1);
    const toggle = wrapper.get(".checkout-list .disclosure-trigger");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    expect(wrapper.get(".checkout-row").text()).toContain(".qa217-fixes/manual/ui");
    await wrapper.get(".checkout-row .script-start").trigger("click");
    await flushPromises();
    expect(stop).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    if (decision === "实例已更换") services.instances = [{ ...instance, id: "new-generation" }];
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("关闭主仓服务");
    const button = decision.startsWith("实") || decision === "停止失败" ? "关闭主服务并启动" : decision;
    Array.from(dialog.querySelectorAll("button")).find(item => item.textContent === button)!.click();
    await flushPromises();
    if (decision === "关闭主服务并启动" || decision === "停止失败") expect(stop).toHaveBeenCalledWith({ workspaceId: "w", instanceId: "primary" });
    else expect(stop).not.toHaveBeenCalled();
    if (decision === "保留主服务并启动" || decision === "关闭主服务并启动") {
      expect(launch).toHaveBeenCalledWith({ workspaceId: "w", projectPath: copy, command: command.command,
        ...(decision === "保留主服务并启动" && { choice: "new-port" }) });
    } else expect(launch).not.toHaveBeenCalled();
    wrapper.unmount();
  },
);

it.each(["workspace:w", "agent-session"])("启动锁期间自动展开一次终端，键盘与快捷键只发送给对应工作区的当前实例（%s）", async creatorSessionId => {
  pinia = createPinia(); setActivePinia(pinia);
  const services = useManagedServicesStore();
  const terminal = vi.fn().mockResolvedValue({ ok: true });
  let service: import("@vela/shared").ManagedServiceInstance = {
    id: "run-1", definitionId: "bi", workspaceId: "w", repositoryPath: "/w/bi", cwd: "/w/bi",
    name: "bi dev", command: "pnpm run dev", status: "starting" as const, ports: [], pids: [11], creatorSessionId,
    consumers: [], output: "选择项目", startedAt: 1, configurationKey: "v1", terminal: "waiting" as const,
  };
  vi.stubGlobal("vela", {
    managedServices: { terminal, list: async () => ({ ok: true, value: [
      { ...service, id: "old", definitionId: "port-10011", terminal: undefined, status: "failed", ports: [10011], startedAt: 0 },
      service,
    ] }), definitions: async () => ({ ok: true, value: [] }) },
    workspaceManagement: {
      projects: async () => ({ projects: [{ path: "/w/bi", repositoryPath: "/w/bi", relativePath: "bi", name: "bi", pluginId: "node",
        language: "TypeScript", framework: "Node", icon: "node", commands: [{ name: "dev", command: service.command }] }], truncated: false, scannedDirectories: 1 }),
      projectPlugins: async () => [], projectOrganization: async () => ({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: false }),
    },
  });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "w" }, global: { plugins: [pinia], stubs: { ServiceTerminal: true } } });
  await services.load("w");
  await flushPromises();
  let finish!: () => void;
  window.vela!.workspaceManagement.launchProjectCommand = () => new Promise(resolve => {
    finish = () => resolve({ ok: true, instanceId: service.id, ports: [], reused: false });
  });
  const launching = services.launchProject({ workspaceId: "w", projectPath: service.cwd, command: service.command });
  expect(services.pending).toBe(true);
  expect(wrapper.get(".project-toggle").text()).toContain("等待输入");
  const toggle = wrapper.get(".previous-runs .disclosure-trigger");
  expect(toggle.attributes("aria-expanded")).toBe("false");
  await toggle.trigger("click");
  expect(wrapper.get(".previous-runs").text()).toContain("10011");
  const pane = wrapper.getComponent({ name: "ServiceTerminal" });
  expect(pane.props("text")).toBe("选择项目");
  pane.vm.$emit("resize", 70, 15);
  pane.vm.$emit("input", "a");
  for (const label of ["下移", "空格", "回车"]) await wrapper.get('[aria-label="' + label + '"]').trigger("click");
  expect(terminal.mock.calls.map(([request]) => request)).toEqual([
    { workspaceId: "w", instanceId: "run-1", type: "resize", cols: 70, rows: 15 },
    ...["a", "\x1b[B", " ", "\r"].map(data => ({ workspaceId: "w", instanceId: "run-1", type: "input", data })),
  ]);
  await wrapper.get(".instance-tag[data-status=waiting] .script-logs").trigger("click");
  service.output += " 更新";
  await services.load("w", { select: false });
  await flushPromises();
  expect(wrapper.find(".terminal-actions").exists()).toBe(false);
  service = { ...service, terminal: "available", status: "ready" };
  await services.load("w", { select: false });
  await flushPromises();
  finish();
  await launching;
  expect(wrapper.get(".instance-tag[data-status=process]").text()).toContain("进程已启动");
  expect(wrapper.text()).not.toContain("就绪");
  service = { ...service, listeners: { pids: [12, 13], ports: [5173, 8787] } };
  await services.load("w", { select: false });
  await flushPromises();
  expect(wrapper.get(".instance-tag[data-status=listening]").text()).toContain(":5173, :8787");
  expect(wrapper.get(".project-toggle").text()).toContain("已监听");
  expect(services.instances.find(item => item.id === service.id)?.ports).toEqual([]);
  service = { ...service, terminal: "waiting" };
  await services.load("w", { select: false });
  await flushPromises();
  expect(wrapper.get(".instance-tag[data-status=waiting]").text()).toContain("等待输入");
  expect(wrapper.text()).not.toContain(":5173");
  wrapper.unmount();
});

it("同仓脚本可并行启动，先完成的请求不会清除另一行的启动状态或错误", async () => {
  let doneDev!: (value: unknown) => void;
  let donePreview!: (value: unknown) => void;
  const launch = vi.fn().mockReturnValueOnce(new Promise(resolve => { doneDev = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { donePreview = resolve; }));
  const wrapper = await launchCatalog(launch, true);
  const rows = wrapper.findAll(".script");
  await rows[0]!.get(".script-start").trigger("click");
  expect(rows[1]!.get(".port-input").attributes("disabled")).toBeUndefined();
  await rows[1]!.get(".port-input").setValue("4199");
  await rows[1]!.get(".script-start").trigger("click");
  expect(launch).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ command: "pnpm run preview", portOverride: 4199 }));
  expect(wrapper.findAll(".script [role=status]")).toHaveLength(2);
  donePreview({ ok: false, code: "conflict", error: "preview port unavailable" });
  await flushPromises();
  expect(rows[1]!.get("[role=alert]").text()).toBe("preview port unavailable");
  expect(rows[0]!.get("[role=status]").text()).toContain("启动中");
  doneDev({ ok: false, code: "conflict", error: "dev failed" });
  await flushPromises();
  expect(rows[0]!.get("[role=alert]").text()).toBe("dev failed");
  expect(rows[1]!.get("[role=alert]").text()).toBe("preview port unavailable");
  for (const row of rows) expect(row.get(".script-start").attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});
