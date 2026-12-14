import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";

import { useManagedServicesStore } from "@/stores/managed-services";
import WorkspaceProjectCatalog from "./WorkspaceProjectCatalog.vue";

let pinia: ReturnType<typeof createPinia>;
afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals(); });

it("filters by name and detected ports without changing a saved group collapse", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const save = vi.fn();
  const projects = ["Auth", "Web"].map(name => ({ name, relativePath: name, path: "/workspace/" + name, commands: [] }));
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({ projects, truncated: false, scannedDirectories: 2 }),
    projectPlugins: async () => [],
    projectOrganization: async () => ({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true, otherCollapseSetByUser: true }),
    localServices: async () => [{ projectPath: "/workspace/Auth", ports: [8123], pids: [4] }],
    saveProjectOrganization: save,
  } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.find(".project").exists()).toBe(false);
  const filter = wrapper.get('input[type="search"]');
  await filter.setValue(":8123");
  await flushPromises();
  expect(wrapper.get(".project-active").text()).toContain("Auth");
  expect(wrapper.findAll(".project")).toHaveLength(1);
  await wrapper.get(".section-toggle").trigger("click");
  expect(wrapper.find(".project").exists()).toBe(false);
  await filter.setValue("web"); await flushPromises();
  expect(wrapper.get(".project").text()).toContain("Web");
  await filter.setValue("unknown"); await flushPromises();
  expect(wrapper.text()).toContain("没有匹配的项目");
  await filter.trigger("keydown", { key: "Escape" }); await flushPromises();
  expect(wrapper.get(".section-toggle").attributes("aria-expanded")).toBe("false");
  expect(save).not.toHaveBeenCalled();
  wrapper.unmount();
});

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
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace", sessionId: "one" }, global: { plugins: [pinia] } });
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

async function launchCatalog(launchProjectCommand: ReturnType<typeof vi.fn>) {
  pinia = createPinia();
  setActivePinia(pinia);
  const project = {
    path: "/workspace/web", repositoryPath: "/workspace/web", relativePath: "web", name: "web",
    pluginId: "vue-vite", language: "TypeScript", framework: "Vite", icon: "vue",
    commands: [{ name: "dev", command: "pnpm run dev", script: "vite", port: 5173 }],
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
    props: { workspaceId: "workspace", sessionId: "one" }, global: { plugins: [pinia] },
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
  expect(launch).toHaveBeenCalledWith({ workspaceId: "workspace", sessionId: "one", projectPath: "/workspace/web", command: "pnpm run dev", portOverride: 5252 });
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

it("surfaces port review and conflict in a dialog and carries both explicit choices to the host", async () => {
  const launch = vi.fn()
    .mockResolvedValueOnce({ ok: false, code: "trust-required", error: "Review first" })
    .mockResolvedValueOnce({ ok: false, code: "choice-required", error: "In use", ports: [5500], consumers: ["two"] })
    .mockResolvedValueOnce({ ok: true, instanceId: "shared", reused: true, ports: [5500] });
  const wrapper = await launchCatalog(launch);
  await wrapper.get(".script-start").trigger("click");
  await flushPromises();
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog().textContent).toContain("Review first");
  expect(dialog().textContent).toContain("pnpm run dev");
  const port = dialog().querySelector("input")!;
  port.value = "5500";
  port.dispatchEvent(new Event("input", { bubbles: true }));
  await flushPromises();
  const press = (label: string) => Array.from(dialog().querySelectorAll("button")).find(button => button.textContent === label)!.click();
  press("已检查，允许只读共享");
  await flushPromises();
  expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ portOverride: 5500, runtimePolicy: "confirmed-read-only" }));
  expect(dialog().textContent).toContain("In use");
  press("复用现有服务");
  await flushPromises();
  expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ portOverride: 5500, choice: "reuse", runtimePolicy: "confirmed-read-only" }));
  expect(dialog()).toBeNull();
  wrapper.unmount();
});

it("drops a stale review when the session changes during launch", async () => {
  let finish!: (result: unknown) => void;
  const launch = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const wrapper = await launchCatalog(launch);
  await wrapper.get(".script-start").trigger("click");
  await wrapper.setProps({ sessionId: "two" });
  finish({ ok: false, code: "trust-required", error: "Old session" });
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
  expect(wrapper.find(".instance-tag button").exists()).toBe(false);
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
  expect(wrapper.findAll(".project-heading strong").map(name => name.text())).toEqual(["docs", "z-console", "auth"]);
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
