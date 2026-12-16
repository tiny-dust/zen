import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ManagedServiceInstance } from "@vela/shared";

import { useWorkspaceStore } from "@/stores/workspace";
import WorkspaceManagementPage from "./WorkspaceManagementPage.vue";

let pinia: ReturnType<typeof createPinia>;
beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
});
afterEach(() => {
  disposePinia(pinia);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const project = {
  path: "/workspace/auth", relativePath: "auth", repositoryPath: "/workspace/auth", name: "auth",
  pluginId: "vue-vite", language: "TypeScript", icon: "vue", framework: "Vite",
  commands: [{ name: "dev", command: "pnpm run dev", script: "vite", port: 5173 }],
};
const local = { projectPath: project.path, ports: [10001], pids: [200], command: "pnpm run dev" };
const managed: ManagedServiceInstance = {
  definitionId: "worker", startedAt: 1, configurationKey: "worker-config",
  id: "shared", workspaceId: "workspace", name: "Managed", repositoryPath: "/workspace", status: "ready",
  pids: [100], ports: [3000], consumers: ["other"], creatorSessionId: "other", output: "",
  command: "node worker.js", cwd: "/workspace/worker",
};
function setup() {
  const api = {
    workspaceManagement: {
      directory: vi.fn().mockResolvedValue("/workspace"),
      reconnect: vi.fn(),
      projects: vi.fn().mockResolvedValue({ projects: [project], truncated: false, scannedDirectories: 1 }),
      projectPlugins: async () => [],
      projectOrganization: async () => ({ groups: [], pinnedProjectPaths: [], otherCollapsed: false, revision: 0 }),
      localServices: vi.fn().mockResolvedValue([]),
      launchProjectCommand: vi.fn().mockResolvedValue({ ok: true, reused: false }),
    },
    managedServices: {
      definitions: async () => ({ ok: true, value: [] }),
      list: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      onChange: vi.fn((_update: (items: ManagedServiceInstance[]) => void) => () => {}),
    },
    session: { create: vi.fn() },
  };
  vi.stubGlobal("vela", api);
  return api;
}
function render(embedded = false) {
  return mount(WorkspaceManagementPage, {
    props: { workspaceId: "workspace", embedded }, global: { plugins: [pinia] },
  });
}

it("starts a project directly in the workspace without requiring or creating a chat", async () => {
  const { workspaceManagement: api, session } = setup();
  const wrapper = render();
  await flushPromises();
  expect(api.directory).toHaveBeenCalledWith("workspace");
  expect(wrapper.find('[role="tablist"], [role="combobox"], [data-testid^="tab-"]').exists()).toBe(false);
  expect(wrapper.text()).not.toMatch(/启动服务前|新建会话|当前会话改动/);
  await wrapper.get(".script-start").trigger("click");
  await flushPromises();
  expect(api.launchProjectCommand).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "workspace", projectPath: "/workspace/auth", command: "pnpm run dev",
  });
  expect(session.create).not.toHaveBeenCalled();
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  wrapper.unmount();
});

it("keeps the embedded header and service count scoped to the selected workspace", async () => {
  const { workspaceManagement: api, managedServices } = setup();
  api.directory.mockImplementation(async (id: string) => "/" + id);
  api.projects.mockResolvedValueOnce({ projects: [project] }).mockResolvedValue({ projects: [] });
  managedServices.list.mockResolvedValueOnce({ ok: true, value: [managed] });
  const wrapper = render(true);
  await flushPromises();
  expect(wrapper.classes()).toContain("wm-embedded");
  expect(wrapper.find('[aria-label="返回对话"]').exists()).toBe(false);
  expect(wrapper.find('[aria-label="刷新"]').exists()).toBe(true);
  expect(wrapper.get(".wm-running").text()).toContain("正在运行 1 个实例");
  await wrapper.setProps({ workspaceId: "next" });
  await flushPromises();
  expect(wrapper.get(".wm-path").text()).toBe("/next");
  expect(api.projects).toHaveBeenLastCalledWith("next");
  expect(managedServices.list).toHaveBeenLastCalledWith({ workspaceId: "next" });
  expect(managedServices.onChange).toHaveBeenCalledOnce();
  const update = managedServices.onChange.mock.calls[0]![0];
  update([managed]);
  await flushPromises();
  expect(wrapper.get(".wm-running").text()).toContain("正在运行 0 个实例");
  expect(wrapper.text()).not.toContain(":3000");
  expect(wrapper.text()).not.toContain("auth");
  update([{ ...managed, workspaceId: "next", terminal: "waiting" }]);
  await flushPromises();
  expect(wrapper.get(".wm-running").text()).toContain("正在运行 0 个实例");
  update([{ ...managed, workspaceId: "next" }]);
  await flushPromises();
  expect(wrapper.get(".wm-running").text()).toContain("正在运行 1 个实例");
  wrapper.unmount();
});

it("deduplicates local listeners, skips overlapping or hidden polls, and recovers after discovery errors", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  const { workspaceManagement: { projects, localServices }, managedServices } = setup();
  managedServices.list.mockResolvedValue({ ok: true, value: [managed] });
  let finish!: (items: unknown[]) => void;
  localServices.mockResolvedValueOnce([local, { ...local, pids: [100], ports: [3000] }])
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("no process access"))
    .mockResolvedValue([{ ...local, command: undefined, ports: [10002] }]);
  const wrapper = render();
  await flushPromises();
  expect(localServices).toHaveBeenCalledWith("workspace");
  expect(wrapper.get(".wm-running").text()).toContain("正在运行 2 个实例");
  const auth = wrapper.findAll(".project").find(card => card.find('[title="/workspace/auth"]').exists())!;
  const observed = auth.get(".project-toggle");
  expect(auth.classes()).toContain("project-active");
  expect(observed.text()).toContain("auth");
  expect(observed.text()).toContain("本机运行");
  expect(observed.text()).toContain(":10001");
  if (observed.attributes("aria-expanded") !== "true") await observed.trigger("click");
  expect(auth.get(".script").text()).toContain(":10001");
  expect(auth.get(".script .log-toggle").attributes("aria-expanded")).toBe("false");
  expect(wrapper.find(".script-start").exists()).toBe(false);
  await vi.advanceTimersByTimeAsync(10000);
  expect(localServices).toHaveBeenCalledTimes(2);
  expect(projects).toHaveBeenCalledTimes(1);
  finish([]);
  await flushPromises();
  expect(wrapper.get(".wm-running").text()).toContain("正在运行 1 个实例");
  expect(wrapper.get(".project-ports").text()).toContain("未启动");
  expect(wrapper.find(".script-start").exists()).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  expect(wrapper.text()).toContain("暂时无法检测本机服务");
  expect(wrapper.get(".project-ports").text()).toContain("状态未知");
  expect(wrapper.get(".wm-running").text()).toContain("托管运行 1 个实例");
  hidden = true;
  await vi.advanceTimersByTimeAsync(5000);
  expect(localServices).toHaveBeenCalledTimes(3);
  hidden = false;
  await vi.advanceTimersByTimeAsync(5000);
  expect(wrapper.get(".project-ports").text()).toContain(":10002");
  expect(wrapper.text()).not.toContain("暂时无法检测本机服务");
  await wrapper.get('[aria-label="刷新"]').trigger("click");
  await flushPromises();
  expect(localServices).toHaveBeenCalledTimes(5);
  expect(projects).toHaveBeenCalledTimes(2);
  wrapper.unmount();
  await vi.advanceTimersByTimeAsync(5000);
  expect(localServices).toHaveBeenCalledTimes(5);
});

it("checks a missing folder once, handles cancellation and reconnects before loading projects", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { workspaceManagement: api } = setup();
  const workspaces = useWorkspaceStore();
  workspaces.groups = [{
    id: "workspace", name: "docs", path: "/old/docs", sessions: [], kind: "workspace",
    pinned: false, archived: false, createdAt: 0,
  }];
  api.directory.mockRejectedValueOnce(new Error("Error invoking remote method 'workspace-management:directory': Error: WORKSPACE_DIRECTORY_MISSING"))
    .mockResolvedValue("/new/docs");
  api.reconnect.mockResolvedValueOnce({ ok: false, code: "cancelled" }).mockResolvedValueOnce({ ok: true, path: "/new/docs" });
  const wrapper = render();
  await flushPromises();
  await vi.advanceTimersByTimeAsync(7500);
  expect(api.directory).toHaveBeenCalledOnce();
  expect(api.projects).not.toHaveBeenCalled();
  expect(wrapper.findAll('[data-testid="directory-recovery"]')).toHaveLength(1);
  expect(wrapper.text()).not.toMatch(/Error invoking|ENOENT/);
  expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  const choose = wrapper.findAll("button").find(button => button.text() === "重新选择目录")!;
  await choose.trigger("click");
  await flushPromises();
  expect(workspaces.groups[0]!.path).toBe("/old/docs");
  expect(api.projects).not.toHaveBeenCalled();
  await choose.trigger("click");
  await flushPromises();
  expect(api.reconnect).toHaveBeenCalledWith("workspace", "/old/docs");
  expect(workspaces.groups[0]!.path).toBe("/new/docs");
  expect(wrapper.text()).toContain("/new/docs");
  expect(wrapper.find('[data-testid="directory-recovery"]').exists()).toBe(false);
  expect(api.projects).toHaveBeenCalledOnce();
  wrapper.unmount();
});

it("stops polling if a service scan loses permission and retries without changing directory", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { workspaceManagement: api } = setup();
  api.localServices.mockRejectedValueOnce(new Error("WORKSPACE_DIRECTORY_DENIED"));
  const wrapper = render();
  await flushPromises();
  const recovery = wrapper.get('[data-testid="directory-recovery"]');
  expect(recovery.text()).toContain("无法访问工作区目录");
  expect(recovery.text()).not.toContain("重新选择目录");
  await vi.advanceTimersByTimeAsync(10000);
  expect(api.localServices).toHaveBeenCalledOnce();
  await recovery.get("button").trigger("click");
  await flushPromises();
  expect(wrapper.find('[data-testid="directory-recovery"]').exists()).toBe(false);
  expect(api.localServices).toHaveBeenCalledTimes(2);
  expect(wrapper.find(".script-start").exists()).toBe(true);
  wrapper.unmount();
});
