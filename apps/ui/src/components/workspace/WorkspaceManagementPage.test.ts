import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";

import { useChatStore } from "@/stores/chat";
import { useWorkspaceManagementStore } from "@/stores/workspace-management";
import WorkspaceManagementPage from "./WorkspaceManagementPage.vue";

let pinia: ReturnType<typeof createPinia>;
afterEach(() => { disposePinia(pinia); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const repository = { id: "repo", path: "/workspace/auth", relativePath: "auth", name: "auth", branch: "main", head: "abcdef", dirtyFiles: ["unrelated.ts"], ownerId: "writer", activeOperations: 1, pinnedServices: [] };
const change = { id: "change", sessionId: "writer", repositoryId: "repo", repositoryName: "auth", path: "auth.ts", branch: "main", head: "abcdef", source: "command", certainty: "observed", at: 1 };
const snapshot = () => ({ workspaceId: "workspace", root: "/workspace", repositories: [repository, { ...repository, id: "unrelated", name: "Untouched repository", path: "/workspace/untouched" }], sessions: [{ id: "writer", title: "Auth session" }, { id: "other", title: "Other session" }], changes: [change] });
function setup() {
  pinia = createPinia(); setActivePinia(pinia);
  const chat = useChatStore(); chat.sessionId = "writer"; chat.sessionWorkspaceId = "workspace";
  return chat;
}
function render() { return mount(WorkspaceManagementPage, { props: { workspaceId: "workspace" }, global: { plugins: [pinia] } }); }

it("defaults to shared services and shows only the selected chat's changed repositories and files", async () => {
  setup();
  const overview = vi.fn(async () => snapshot());
  vi.stubGlobal("vela", { workspaceManagement: { overview } });
  const wrapper = render(); await flushPromises();
  expect(wrapper.find('[data-testid="tab-services"]').attributes("aria-pressed")).toBe("true");
  expect(wrapper.find('[data-testid="tab-repositories"]').exists()).toBe(false);
  await wrapper.find('[data-testid="tab-changes"]').trigger("click");
  expect(overview).toHaveBeenCalledWith("workspace", "writer");
  expect(wrapper.text()).toContain("auth.ts");
  expect(wrapper.text()).not.toContain("unrelated.ts");
  expect(wrapper.text()).not.toContain("Untouched repository");
  expect(wrapper.text()).not.toContain("写入占用");
  expect(wrapper.find('[data-testid="advanced-workcopies"]').exists()).toBe(false);
  wrapper.unmount();
});

it("reviews an isolated change at its execution repository and shows its retained conflict", async () => {
  setup();
  const diff = vi.fn(async () => "+private edit");
  vi.stubGlobal("vela", { workspaceManagement: { overview: async () => ({ ...snapshot(), changes: [{ ...change, executionPath: "/private/auth" }], isolations: [
    { sessionId: "writer", source: "/workspace/auth", target: "/private/auth", state: "conflict", error: "Source file changed" },
    { sessionId: "other", source: "/workspace/auth", target: "/private/other", state: "pending" },
  ] }), diff } });
  const wrapper = render(); await flushPromises();
  await wrapper.find('[data-testid="tab-changes"]').trigger("click");
  expect(wrapper.text()).toContain("回写冲突"); expect(wrapper.text()).toContain("/private/auth");
  expect(wrapper.text()).not.toContain("/private/other");
  await wrapper.find('[data-testid="diff-auth.ts"]').trigger("click"); await flushPromises();
  expect(diff).toHaveBeenCalledWith("workspace", "/private/auth", "auth.ts");
  expect(wrapper.find('[data-testid="inline-diff"]').text()).toBe("+private edit");
  wrapper.unmount();
});

it("switches changed repository scope from A to B while shared services stay visible", async () => {
  const chat = setup();
  const list = vi.fn(async () => ({ ok: true, value: [{ id: "shared", workspaceId: "workspace", name: "Shared service", repositoryPath: "/workspace", status: "ready", ports: [], consumers: ["other"], creatorSessionId: "other", output: "", command: "node service.js", cwd: "/workspace" }] }));
  const overview = vi.fn(async (_id: string, sessionId: string) => ({ ...snapshot(), changes: sessionId === "writer" ? [change] : [] }));
  vi.stubGlobal("vela", { workspaceManagement: { overview }, managedServices: { definitions: async () => ({ ok: true, value: [] }), list, onChange: () => () => {} } });
  const wrapper = render(); await flushPromises();
  expect(wrapper.text()).toContain("Shared service");
  chat.sessionId = "other"; await flushPromises();
  expect(wrapper.text()).toContain("Shared service"); expect(list).toHaveBeenCalledTimes(1);
  expect(overview).toHaveBeenLastCalledWith("workspace", "other");
  await wrapper.find('[data-testid="tab-changes"]').trigger("click");
  expect(wrapper.find('[data-testid="changed-repository-repo"]').exists()).toBe(false);
  wrapper.unmount();
});

it("shows a session selection empty state with no repository catalog", async () => {
  setup(); const chat = useChatStore(); chat.sessionId = ""; chat.sessionWorkspaceId = "different";
  vi.stubGlobal("vela", { workspaceManagement: { overview: async () => ({ ...snapshot(), sessions: [] }) } });
  const wrapper = render(); await flushPromises(); await wrapper.find('[data-testid="tab-changes"]').trigger("click");
  expect(wrapper.text()).toContain("选择会话");
  expect(wrapper.find('[data-testid="changed-repository-repo"]').exists()).toBe(false);
  expect(useWorkspaceManagementStore().overview?.repositories).toEqual([]);
  wrapper.unmount();
});

it("polls silently without overlapping requests and stops when hidden or unmounted", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); setup();
  let hidden = false; vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  let resolve!: (value: ReturnType<typeof snapshot>) => void;
  const pending = new Promise<ReturnType<typeof snapshot>>((done) => { resolve = done; });
  const overview = vi.fn().mockResolvedValueOnce(snapshot()).mockReturnValueOnce(pending).mockResolvedValue(snapshot());
  vi.stubGlobal("vela", { workspaceManagement: { overview } });
  const wrapper = render(); await flushPromises(); await vi.advanceTimersByTimeAsync(2500);
  expect(overview).toHaveBeenCalledTimes(2); expect(useWorkspaceManagementStore().loading).toBe(false);
  await vi.advanceTimersByTimeAsync(5000); expect(overview).toHaveBeenCalledTimes(2);
  resolve(snapshot()); await flushPromises(); hidden = true;
  await vi.advanceTimersByTimeAsync(2500); expect(overview).toHaveBeenCalledTimes(2);
  wrapper.unmount(); await vi.advanceTimersByTimeAsync(5000); expect(overview).toHaveBeenCalledTimes(2);
});

it("shows read-only listeners without a session, deduplicates managed instances and refreshes without rescanning", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const chat = setup();
  chat.sessionId = "";
  const project = {
    path: "/workspace/auth", relativePath: "auth", repositoryPath: "/workspace/auth", name: "auth",
    pluginId: "vue-vite", language: "TypeScript", icon: "vue", framework: "Vite",
    commands: [{ name: "dev", command: "pnpm run dev", port: 5173 }],
  };
  const projects = vi.fn(async () => ({ projects: [project], truncated: false, scannedDirectories: 1 }));
  const managed = { id: "shared", workspaceId: "workspace", name: "Managed", repositoryPath: "/workspace", status: "ready",
    pids: [100], ports: [3000], consumers: ["other"], creatorSessionId: "other", output: "", command: "node worker.js", cwd: "/workspace/worker" };
  const local = { projectPath: project.path, ports: [10001], pids: [200], command: "pnpm run dev" };
  let finish!: (items: unknown[]) => void;
  const localServices = vi.fn().mockResolvedValueOnce([local, { ...local, pids: [100], ports: [3000] }])
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("no process access"))
    .mockResolvedValue([{ ...local, command: undefined, ports: [10002] }]);
  vi.stubGlobal("vela", {
    workspaceManagement: { overview: async () => ({ ...snapshot(), sessions: [] }), projects, projectPlugins: async () => [],
      projectOrganization: async () => ({ groups: [], pinnedProjectPaths: [], otherCollapsed: false, revision: 0 }), localServices },
    managedServices: { list: async () => ({ ok: true, value: [managed] }), definitions: async () => ({ ok: true, value: [] }) },
  });
  const wrapper = render(); await flushPromises();
  expect(localServices).toHaveBeenCalledWith("workspace");
  expect(wrapper.get(".wm-running").text()).toContain("正在运行 2 个实例");
  expect(wrapper.find(".running-services").exists()).toBe(false);
  const observed = wrapper.get(".project-active .project-toggle");
  expect(observed.text()).toContain("auth");
  expect(observed.text()).toContain("本机运行");
  expect(observed.text()).toContain(":10001");
  expect(wrapper.get(".project-ports").text()).toContain(":10001");
  expect(wrapper.get(".script").text()).toContain(":10001");
  expect(wrapper.get(".script").find("button,input").exists()).toBe(false);
  await vi.advanceTimersByTimeAsync(10000);
  expect(localServices).toHaveBeenCalledTimes(2);
  expect(projects).toHaveBeenCalledTimes(1);
  finish([]); await flushPromises();
  expect(wrapper.get(".wm-running").text()).toContain("正在运行 1 个实例");
  expect(wrapper.get(".project-ports").text()).toContain("未启动");
  expect(wrapper.find(".script-start").exists()).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  expect(wrapper.text()).toContain("暂时无法检测本机服务");
  expect(wrapper.get(".project-ports").text()).toContain("状态未知");
  expect(wrapper.get(".wm-running").text()).toContain("托管运行 1 个实例");
  await wrapper.get('[data-testid="tab-changes"]').trigger("click");
  await vi.advanceTimersByTimeAsync(5000);
  expect(localServices).toHaveBeenCalledTimes(3);
  await wrapper.get('[data-testid="tab-services"]').trigger("click");
  await flushPromises();
  expect(wrapper.get(".project-ports").text()).toContain(":10002");
  expect(wrapper.find(".script-start").exists()).toBe(true);
  expect(wrapper.get(".script").text()).not.toContain(":10002");
  expect(wrapper.text()).not.toContain("暂时无法检测本机服务");
  await wrapper.get('[aria-label="刷新"]').trigger("click");
  await flushPromises();
  expect(localServices).toHaveBeenCalledTimes(5);
  expect(projects).toHaveBeenCalledTimes(2);
  wrapper.unmount();
  await vi.advanceTimersByTimeAsync(5000);
  expect(localServices).toHaveBeenCalledTimes(5);
});

it("checks a missing folder once and reconnects the same workspace before loading projects", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  setup();
  const { useWorkspaceStore } = await import("@/stores/workspace");
  const workspaces = useWorkspaceStore();
  workspaces.groups = [{ id: "workspace", name: "docs", path: "/old/docs", sessions: [{ id: "writer" }] }] as typeof workspaces.groups;
  const directory = vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'workspace-management:directory': Error: WORKSPACE_DIRECTORY_MISSING"))
    .mockResolvedValue("/new/docs");
  const reconnect = vi.fn().mockResolvedValueOnce({ ok: false, code: "cancelled" }).mockResolvedValueOnce({ ok: true, path: "/new/docs" });
  const projects = vi.fn(async () => ({ projects: [], truncated: false, scannedDirectories: 1 }));
  const overview = vi.fn(async () => ({ ...snapshot(), root: "/new/docs" }));
  vi.stubGlobal("vela", {
    workspaceManagement: { directory, reconnect, overview, projects, projectPlugins: async () => [] },
    managedServices: { list: async () => ({ ok: true, value: [] }), definitions: async () => ({ ok: true, value: [] }) },
  });
  const wrapper = render(); await flushPromises();
  await vi.advanceTimersByTimeAsync(7500);
  expect(directory).toHaveBeenCalledTimes(1);
  expect(overview).not.toHaveBeenCalled();
  expect(projects).not.toHaveBeenCalled();
  expect(wrapper.findAll('[data-testid="directory-recovery"]')).toHaveLength(1);
  expect(wrapper.text()).not.toMatch(/Error invoking|ENOENT|启动服务前/);
  expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  const choose = wrapper.findAll("button").find(button => button.text() === "重新选择目录")!;
  await choose.trigger("click"); await flushPromises();
  expect(workspaces.groups[0]!.path).toBe("/old/docs");
  await choose.trigger("click"); await flushPromises();
  expect(reconnect).toHaveBeenCalledWith("workspace", "/old/docs");
  expect(workspaces.groups[0]!.path).toBe("/new/docs");
  expect(wrapper.text()).toContain("/new/docs");
  expect(wrapper.find('[data-testid="directory-recovery"]').exists()).toBe(false);
  expect(overview).toHaveBeenCalledWith("workspace", "writer");
  expect(projects).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

it("uses a compact embedded header without leaving-chat navigation", async () => {
  setup(); vi.stubGlobal("vela", { workspaceManagement: { overview: async () => snapshot() } });
  const wrapper = mount(WorkspaceManagementPage, { props: { workspaceId: "workspace", embedded: true }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.classes()).toContain("wm-embedded");
  expect(wrapper.find('[aria-label="返回对话"]').exists()).toBe(false);
  expect(wrapper.find('[aria-label="刷新"]').exists()).toBe(true);
  expect(wrapper.find('[data-testid="tab-services"]').exists()).toBe(true);
  expect(wrapper.find('[data-testid="tab-changes"]').exists()).toBe(true);
  wrapper.unmount();
});

it("keeps an unpersisted draft out of service launches and lets an empty workspace create a session without changing chat", async () => {
  const chat = setup();
  const { useWorkspaceStore } = await import("@/stores/workspace");
  const workspace = useWorkspaceStore();
  workspace.groups = [{ id: "workspace", sessions: [{ id: "old", archived: true }] }] as typeof workspace.groups;
  const create = vi.fn(async (_workspaceId: string, id: string) => ({ id, title: "Service session" }));
  const overview = vi.fn(async (_id: string, sessionId?: string) => ({
    ...snapshot(), sessions: sessionId ? [{ id: sessionId, title: "Service session" }] : [{ id: "old", title: "Archived" }],
  }));
  vi.stubGlobal("vela", { workspaceManagement: { overview }, session: { create } });
  const wrapper = render();
  await flushPromises();
  expect(overview).toHaveBeenCalledWith("workspace", undefined);
  expect(wrapper.text()).toContain("启动服务前");
  await wrapper.findAll("button").find(button => button.text() === "新建会话")!.trigger("click");
  await flushPromises();
  expect(create).toHaveBeenCalledTimes(1);
  expect(overview).toHaveBeenLastCalledWith("workspace", create.mock.calls[0]![1]);
  expect(chat.sessionId).toBe("writer");
  expect(wrapper.text()).toContain("Service session");
  wrapper.unmount();
});
