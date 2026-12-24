import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import WorkspaceServices from "./WorkspaceServices.vue";

let pinia: ReturnType<typeof createPinia>;
afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals(); });
it("confirms shared impact before restarting an instance and refreshes its output", async () => {
  const { default: ConfirmDialog } = await import("@/components/base/ConfirmDialog.vue");
  pinia = createPinia(); setActivePinia(pinia);
  let restarted = false;
  let stopped = false;
  const instance = { id: "auth-instance", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace", name: "Auth", command: "node auth.js", status: "ready", ports: [3000], pids: [4], creatorSessionId: "one", consumers: ["one", "two"], output: "Old output", startedAt: 1, configurationKey: "v1" };
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ({ ok: true, value: [] }),
    list: async () => ({ ok: true, value: [{ ...instance, output: restarted ? "Restarted output" : "Old output" }] }),
    onChange: () => () => {},
    restart: async ({ instanceId }: { instanceId: string }) => { if (instanceId !== "auth-instance") throw new Error("Wrong instance"); restarted = true; return { ok: true, value: instance }; },
    stop: async ({ instanceId }: { instanceId: string }) => { if (instanceId !== "auth-instance") throw new Error("Wrong instance"); stopped = true; return { ok: true, value: undefined }; },
  } });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.find(".service-row").exists()).toBe(false);
  const restart = wrapper.get(".script-restart");
  expect(restart).toBeDefined();
  await restart?.trigger("click");
  expect(restarted).toBe(false);
  expect(wrapper.findComponent(ConfirmDialog).props("description")).toContain("整个工作区");
  wrapper.findComponent(ConfirmDialog).vm.$emit("confirm");
  await flushPromises();
  await wrapper.get(".script-logs")?.trigger("click");
  expect(wrapper.find("pre").text()).toBe("Restarted output");
  await wrapper.get(".script-stop")?.trigger("click");
  expect(stopped).toBe(false);
  wrapper.findComponent(ConfirmDialog).vm.$emit("confirm");
  await flushPromises();
  expect(stopped).toBe(true);
  wrapper.unmount();
});
it("keeps source version, cleanup failure and logs inspectable", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ({ ok: true, value: [] }),
    list: async () => ({ ok: true, value: [{ id: "auth-instance", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace/auth", cwd: "/workspace/auth", name: "Auth API", command: "node auth.js", status: "cleanup-unconfirmed", ports: [3000], pids: [4], creatorSessionId: "one", consumers: ["one", "two"], output: "Server log stays available", error: "Cleanup not confirmed", startedAt: 1, configurationKey: "v1", version: { branch: "auth-branch", head: "abcd123456", dirty: true } }] }), onChange: () => () => {},
  } });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.text()).toContain("auth-branch");

  expect(wrapper.text()).not.toMatch(/消费者|创建会话|不再使用|保护验证/);
  expect(wrapper.text()).toContain("Cleanup not confirmed");
  await wrapper.get(".script-logs")!.trigger("click");
  expect(wrapper.find("pre").text()).toBe("Server log stays available");
  wrapper.unmount();
});

it("requires explicit manual-stop confirmation before acknowledging an unknown recovered instance", async () => {
  const { default: ConfirmDialog } = await import("@/components/base/ConfirmDialog.vue");
  pinia = createPinia(); setActivePinia(pinia);
  let acknowledged = false;
  const old = { id: "unknown-instance", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace/auth", cwd: "/workspace/auth", name: "Old auth", command: "node auth.js", status: "unknown", ports: [], pids: [42], creatorSessionId: "one", consumers: [], output: "old log", startedAt: 1, configurationKey: "v1" };
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: [{ ...old, status: acknowledged ? "exited" : "unknown" }] }), onChange: () => () => {},
    acknowledge: async ({ instanceId }: { instanceId: string }) => { if (instanceId !== "unknown-instance") throw new Error("Wrong instance"); acknowledged = true; return { ok: true, value: undefined }; },
  } });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  await wrapper.findAll("button").find((button) => button.text() === "确认已手动停止")!.trigger("click");
  expect(acknowledged).toBe(false);
  expect(wrapper.findComponent(ConfirmDialog).props("description")).toContain("不会终止旧进程");
  wrapper.findComponent(ConfirmDialog).vm.$emit("confirm");
  await flushPromises();
  expect(acknowledged).toBe(true);
  expect(wrapper.text()).toContain("已退出");
  wrapper.unmount();
});

it("keeps existing external services inspectable without process controls", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const stop = vi.fn();
  const restart = vi.fn();
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ({ ok: true, value: [] }),
    list: async () => ({ ok: true, value: [{ id: "external", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace", name: "Auth", command: "node auth.js", ownership: "external", status: "ready", ports: [3000], pids: [4], creatorSessionId: "one", consumers: ["one", "two"], output: "Observed service output", startedAt: 1, configurationKey: "v1" }] }),
    onChange: () => () => {}, stop, restart,
  } });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace" }, global: { plugins: [pinia] } });
  await flushPromises();

  expect(wrapper.text()).toContain("外部进程，只读复用");
  expect(wrapper.text()).not.toMatch(/消费者|创建会话|不再使用|保护验证/);
  expect(wrapper.text()).toContain("运行中");
  expect(wrapper.find(".script-restart,.script-stop").exists()).toBe(false);
  await wrapper.get(".script-logs")?.trigger("click");
  expect(wrapper.find("pre").text()).toBe("Observed service output");
  expect(stop).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
  wrapper.unmount();
});

it("shows one service row after a restart replaces its exited generation", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const old = { id: "old", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace/FE", name: "Auth", command: "pnpm dev", status: "exited", ports: [], pids: [], creatorSessionId: "one", consumers: [], output: "", startedAt: 1, configurationKey: "v1" };
  vi.stubGlobal("vela", { managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: [old, { ...old, id: "new", startedAt: 2, status: "ready" }] }), onChange: () => () => {} } });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.findAll("article")).toHaveLength(1);
  expect(wrapper.text()).toContain("进程已启动");
  expect(wrapper.text()).not.toContain("已监听");
  expect(wrapper.text()).not.toContain("已退出");
  wrapper.unmount();
});

it("keeps managed logs, restart and stop in the matching project with no separate running list", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const project = { path: "/workspace/web", relativePath: "web", repositoryPath: "/workspace", name: "web",
    pluginId: "vite", language: "TypeScript", framework: "Vite", icon: "node", commands: [{ name: "dev", command: "npm run dev" }] };
  const instance = { id: "web", definitionId: "dev", workspaceId: "workspace", repositoryPath: "/workspace", cwd: project.path,
    name: "Web server", command: "npm run dev", status: "ready", ports: [5173], pids: [4], creatorSessionId: "one",
    consumers: ["one"], output: "App running", startedAt: 1, configurationKey: "v1" };
  vi.stubGlobal("vela", {
    workspaceManagement: { projects: async () => ({ projects: [project], truncated: false, scannedDirectories: 1 }), projectPlugins: async () => [] },
    managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: [instance] }) },
  });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.find(".running-services").exists()).toBe(false);
  expect(wrapper.findAll(".script-logs")).toHaveLength(1);
  const app = wrapper.get(".project-active");
  await app.get(".script-logs").trigger("click");
  await flushPromises();
  expect(app.get("pre").text()).toBe("App running");
  expect(app.get(".script-logs").attributes("aria-expanded")).toBe("true");
  expect(app.get(".instance-tag .script-restart").attributes("aria-label")).toContain("重启");
  expect(app.get(".instance-tag .script-stop").attributes("aria-label")).toContain("停止");
  await app.get(".script-logs").trigger("click");
  expect(app.find("pre").exists()).toBe(false);
  await app.get(".script-logs").trigger("click");
  expect(app.get("pre").text()).toBe("App running");
  wrapper.unmount();
});

it("forwards a missing directory to the page once without duplicating its raw error", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const message = "Error invoking remote method 'workspace-management:projects': Error: WORKSPACE_DIRECTORY_MISSING";
  vi.stubGlobal("vela", {
    workspaceManagement: { projects: async () => { throw new Error(message); }, projectPlugins: async () => [] },
    managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: [] }) },
  });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.emitted("directory-error")).toEqual([[message]]);
  expect(wrapper.text()).not.toContain("WORKSPACE_DIRECTORY_MISSING");
  wrapper.unmount();
});

it("keeps linked branch, detached listener and running main checkout in one card, with per-instance actions", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const path = "/tars/console", feature = "/trees/feature/console", detached = "/trees/review/console";
  const project = { path, repositoryPath: path, relativePath: "console", name: "console", icon: "node", commands: [{ name: "dev", command: "npm run dev" }] };
  const serviceCheckouts = [
    { path, root: path, projectPath: path, branch: "main" },
    { path: feature, root: feature, projectPath: path, branch: "dev/2" },
    { path: detached, root: detached, projectPath: path, head: "abcdef12345" },
  ];
  const base = { id: "first", workspaceId: "w", creatorSessionId: "a", definitionId: "one", repositoryPath: path, cwd: path, command: "npm run dev",
    output: "main log", ports: [10003], status: "ready", name: "console", pids: [20], consumers: ["a"], startedAt: 1 };
  const secondary = { ...base, id: "second", definitionId: "two", repositoryPath: feature, cwd: feature, ports: [10004], pids: [25], output: "feature log", version: { branch: "dev/2" } };
  const stop = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("vela", {
    workspaceManagement: {
      projects: async () => ({ projects: [project], serviceCheckouts }), projectPlugins: async () => [],
      localServices: async () => [{ projectPath: detached, ports: [10005], pids: [30] }, { projectPath: feature, ports: [10004], pids: [25] }],
    },
    managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: [base, secondary] }), stop },
  });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "w", workspaceRoot: "/tars" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.findAll(".project")).toHaveLength(1);
  const card = wrapper.get(".project-active");
  await card.get(".checkout-list .disclosure-trigger").trigger("click");
  const rows = card.findAll(".checkout-row");
  expect(rows).toHaveLength(2);
  expect(card.get(".project-toggle").text()).toMatch(/main.*10003/);
  expect(rows[0]!.text()).toMatch(/dev\/2.*feature.*10004/);
  expect(rows[1]!.text()).toMatch(/abcdef12.*review.*10005/);
  await rows[0]!.get(".script-logs").trigger("click");
  await flushPromises();
  expect(card.get("pre").text()).toBe("feature log");
  await rows[0]!.get(".script-stop").trigger("click");
  const { default: Confirm } = await import("@/components/base/ConfirmDialog.vue");
  const dialog = wrapper.getComponent(Confirm);
  expect(dialog.props("description")).toContain(feature);
  expect(dialog.props("description")).toContain(":10004");
  dialog.vm.$emit("confirm");
  await flushPromises();
  expect(stop).toHaveBeenCalledWith({ instanceId: "second", workspaceId: "w" });
  wrapper.unmount();
});

it("cancels the workspace startup while the launch lock is held", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const { useManagedServicesStore } = await import("@/stores/managed-services");
  const store = useManagedServicesStore();
  const path = "/tars/api";
  const item = { id: "start", workspaceId: "w", creatorSessionId: "self", definitionId: "one", repositoryPath: path, cwd: path,
    command: "node app.js", status: "starting", name: "api", ports: [9000], pids: [53], consumers: [], startedAt: 1 };
  const stop = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("vela", {
    workspaceManagement: { projects: async () => ({ projects: [{ path, repositoryPath: path, relativePath: "api", name: "api", commands: [] }] }), projectPlugins: async () => [] },
    managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: [item] }), stop },
  });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "w", workspaceRoot: "/tars" }, global: { plugins: [pinia] } });
  await flushPromises();
  let finish!: () => void;
  window.vela!.workspaceManagement.launchProjectCommand = () => new Promise(resolve => {
    finish = () => resolve({ ok: false, code: "cancelled", error: "cancelled" });
  });
  const launching = store.launchProject({ workspaceId: "w", projectPath: path, command: item.command });
  expect(wrapper.text()).not.toContain("取消启动");
  await wrapper.get(".script-stop").trigger("click");
  expect(stop).toHaveBeenCalledWith({ instanceId: "start", workspaceId: "w", cancelStartupOnly: true });
  expect(store.pending).toBe(true);
  finish();
  await launching;
  wrapper.unmount();
});
