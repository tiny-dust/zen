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
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace", sessionId: "one", repositories: [], sessions: [] }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.find(".service-row").exists()).toBe(false);
  await wrapper.get('[data-testid="service-details-toggle"]').trigger("click");
  const restart = wrapper.findAll("button").find((button) => button.text() === "重启实例");
  expect(restart).toBeDefined();
  await restart?.trigger("click");
  expect(restarted).toBe(false);
  expect(wrapper.findComponent(ConfirmDialog).props("description")).toContain("2");
  wrapper.findComponent(ConfirmDialog).vm.$emit("confirm");
  await flushPromises();
  await wrapper.findAll("button").find((button) => button.text() === "实时输出")?.trigger("click");
  expect(wrapper.find("pre").text()).toBe("Restarted output");
  await wrapper.findAll("button").find((button) => button.text() === "停止实例")?.trigger("click");
  expect(stopped).toBe(false);
  wrapper.findComponent(ConfirmDialog).vm.$emit("confirm");
  await flushPromises();
  expect(stopped).toBe(true);
  wrapper.unmount();
});
it("keeps source version, shared consumers, cleanup failure and logs inspectable", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ({ ok: true, value: [] }),
    list: async () => ({ ok: true, value: [{ id: "auth-instance", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace/auth", cwd: "/workspace/auth", name: "Auth API", command: "node auth.js", status: "cleanup-unconfirmed", ports: [3000], pids: [4], creatorSessionId: "one", consumers: ["one", "two"], output: "Server log stays available", error: "Cleanup not confirmed", startedAt: 1, configurationKey: "v1", version: { branch: "auth-branch", head: "abcd123456", dirty: true } }] }), onChange: () => () => {},
  } });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace", sessionId: "one", repositories: [], sessions: [{ id: "one", title: "First session" }, { id: "two", title: "Second session" }] }, global: { plugins: [pinia] } });
  await flushPromises();
  await wrapper.get('[data-testid="service-details-toggle"]').trigger("click");
  expect(wrapper.text()).toContain("auth-branch");
  expect(wrapper.text()).toContain("abcd1234");
  expect(wrapper.text()).toContain("First session, Second session");
  expect(wrapper.text()).toContain("Cleanup not confirmed");
  await wrapper.findAll("button").find((button) => button.text() === "实时输出")!.trigger("click");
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
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace", sessionId: "one", repositories: [], sessions: [] }, global: { plugins: [pinia] } });
  await flushPromises();
  await wrapper.get('[data-testid="service-details-toggle"]').trigger("click");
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
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace", sessionId: "one", repositories: [], sessions: [{ id: "one", title: "First session" }, { id: "two", title: "Second session" }] }, global: { plugins: [pinia] } });
  await flushPromises();
  await wrapper.get('[data-testid="service-details-toggle"]').trigger("click");
  expect(wrapper.text()).toContain("已存在的服务");
  expect(wrapper.text()).toContain("外部进程，只读复用");
  expect(wrapper.text()).toContain("First session, Second session");
  expect(wrapper.text()).toContain("就绪");
  expect(wrapper.findAll("button").some((button) => ["重启实例", "停止实例"].includes(button.text()))).toBe(false);
  await wrapper.findAll("button").find((button) => button.text() === "实时输出")?.trigger("click");
  expect(wrapper.find("pre").text()).toBe("Observed service output");
  expect(stop).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
  wrapper.unmount();
});

it("shows one service row after a restart replaces its exited generation", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const old = { id: "old", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace/FE", name: "Auth", command: "pnpm dev", status: "exited", ports: [], pids: [], creatorSessionId: "one", consumers: [], output: "", startedAt: 1, configurationKey: "v1" };
  vi.stubGlobal("vela", { managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: [old, { ...old, id: "new", startedAt: 2, status: "ready" }] }), onChange: () => () => {} } });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace", sessionId: "one", repositories: [], sessions: [] }, global: { plugins: [pinia] } });
  await flushPromises();
  await wrapper.get('[data-testid="service-details-toggle"]').trigger("click");
  expect(wrapper.findAll("article")).toHaveLength(1);
  expect(wrapper.text()).toContain("就绪"); expect(wrapper.text()).not.toContain("已退出");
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
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace", sessionId: "one", repositories: [], sessions: [] }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.find(".running-services").exists()).toBe(false);
  expect(wrapper.findAll("[data-testid=service-details-toggle]")).toHaveLength(1);
  const app = wrapper.get(".project-active");
  await app.get("[data-testid=service-details-toggle]").trigger("click");
  expect(app.text()).toContain("重启实例");
  expect(app.text()).toContain("停止实例");
  await app.findAll("button").find(button => button.text() === "实时输出")!.trigger("click");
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
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace", sessionId: "one", repositories: [], sessions: [] }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.emitted("directory-error")).toEqual([[message]]);
  expect(wrapper.text()).not.toContain("WORKSPACE_DIRECTORY_MISSING");
  wrapper.unmount();
});
