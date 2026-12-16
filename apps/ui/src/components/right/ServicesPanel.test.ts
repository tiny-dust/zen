import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { useChatStore } from "@/stores/chat";
import { useManagedServicesStore } from "@/stores/managed-services";
import ServicesPanel from "./ServicesPanel.vue";

let pinia: ReturnType<typeof createPinia>;
afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals(); });

it("opens a session's shared service in place with logs and a confirmed restart", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const chat = useChatStore(); chat.sessionId = "current"; chat.sessionWorkspaceId = "workspace";
  useManagedServicesStore().focusedId = "shared";
  let restarted = false;
  let stopped = false;
  const shared = { id: "shared", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace", name: "Shared auth", command: "node auth.js", status: "ready", ports: [3000], pids: [4], creatorSessionId: "other", consumers: ["current", "other", "keepalive:shared"], output: "Auth output", startedAt: 1, configurationKey: "v1" };
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ({ ok: true, value: [] }),
    list: async () => ({ ok: true, value: [shared, { ...shared, id: "foreign", name: "Other service", consumers: ["other"] }, { ...shared, id: "retained", creatorSessionId: "current", name: "My retained service", consumers: ["keepalive:retained"] }] }),
    onChange: () => () => {},
    restart: async ({ instanceId }: { instanceId: string }) => { if (instanceId !== "shared") throw new Error("Wrong instance"); restarted = true; return { ok: true, value: shared }; },
    stop: async ({ instanceId }: { instanceId: string }) => { if (instanceId !== "shared") throw new Error("Wrong instance"); stopped = true; return { ok: true, value: undefined }; },
  } });
  const wrapper = mount(ServicesPanel, { global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.text()).toContain("Shared auth");
  expect(wrapper.text()).toContain("Other service");
  expect(wrapper.text()).toContain("My retained service");
  expect(wrapper.text()).toContain("2 个会话使用");
  expect(wrapper.find("pre").text()).toBe("Auth output");
  const restart = wrapper.findAll("button").find((button) => button.attributes("aria-label") === "重启实例");
  expect(restart).toBeDefined();
  await restart?.trigger("click");
  expect(restarted).toBe(false);
  wrapper.findComponent(ConfirmDialog).vm.$emit("confirm");
  await flushPromises();
  expect(restarted).toBe(true);
  await wrapper.find('[aria-label="停止实例"]').trigger("click");
  expect(stopped).toBe(false);
  wrapper.findComponent(ConfirmDialog).vm.$emit("confirm");
  await flushPromises();
  expect(stopped).toBe(true);
  wrapper.unmount();
});

it("shows existing external services as read only while keeping status, consumers and output", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const chat = useChatStore(); chat.sessionId = "current"; chat.sessionWorkspaceId = "workspace";
  useManagedServicesStore().focusedId = "external";
  const stop = vi.fn();
  const restart = vi.fn();
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ({ ok: true, value: [] }),
    list: async () => ({ ok: true, value: [{ id: "external", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace", name: "Existing auth", command: "node auth.js", ownership: "external", status: "ready", ports: [3000], pids: [4], creatorSessionId: "other", consumers: ["current", "other"], output: "Observed auth output", startedAt: 1, configurationKey: "v1" }] }),
    onChange: () => () => {}, stop, restart,
  } });
  const wrapper = mount(ServicesPanel, { global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.text()).toContain("已存在的服务");
  expect(wrapper.text()).toContain("外部进程，只读复用");
  expect(wrapper.text()).toContain("就绪");
  expect(wrapper.text()).toContain("2 个会话使用");
  expect(wrapper.find("pre").text()).toBe("Observed auth output");
  expect(wrapper.find('[aria-label="重启实例"]').exists()).toBe(false);
  expect(wrapper.find('[aria-label="停止实例"]').exists()).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
  wrapper.unmount();
});

it("keeps active chat workspace services visible while the board loads a different workspace", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const chat = useChatStore(); chat.sessionId = "current"; chat.sessionWorkspaceId = "chat-workspace";
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ({ ok: true, value: [] }),
    list: async ({ workspaceId }: { workspaceId: string }) => ({ ok: true, value: [{ id: workspaceId, definitionId: "auth", workspaceId, repositoryPath: "/workspace", cwd: "/workspace", name: `${workspaceId} service`, command: "node auth.js", status: "ready", ports: [], pids: [], creatorSessionId: "other", consumers: [], output: "", startedAt: 1, configurationKey: "v1" }] }),
    onChange: () => () => {},
  } });
  const wrapper = mount(ServicesPanel, { global: { plugins: [pinia] } }); await flushPromises();
  await useManagedServicesStore().load("board-workspace"); await flushPromises();
  expect(wrapper.text()).toContain("chat-workspace service");
  expect(wrapper.text()).not.toContain("board-workspace service");
  wrapper.unmount();
});

it("shows the restarted generation once while retaining services at another working directory", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const chat = useChatStore(); chat.sessionId = "current"; chat.sessionWorkspaceId = "workspace";
  const old = { id: "old", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace/FE", name: "Auth FE", command: "pnpm dev", status: "exited", ports: [], pids: [], creatorSessionId: "one", consumers: [], output: "", startedAt: 1, configurationKey: "v1" };
  vi.stubGlobal("vela", { managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: [old, { ...old, id: "new", startedAt: 2, status: "ready" }, { ...old, id: "backend", cwd: "/workspace/BE", name: "Auth BE", status: "ready" }] }), onChange: () => () => {} } });
  const wrapper = mount(ServicesPanel, { global: { plugins: [pinia] } }); await flushPromises();
  expect(wrapper.findAll("section")).toHaveLength(2);
  expect(wrapper.text()).toContain("Auth FE"); expect(wrapper.text()).toContain("Auth BE"); expect(wrapper.text()).not.toContain("已退出");
  wrapper.unmount();
});

it("confirms the terminal process group and never stops a replacement after confirmation", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const { useAgentServicesStore } = await import("@/stores/agent-services");
  const services = useAgentServicesStore();
  const kill = vi.spyOn(services, "kill").mockResolvedValue({ ok: true });
  useChatStore().sessionId = "s";
  const item = { id: "service", cwd: "/app", sessionId: "s", startedAt: 1, label: "Docs", command: "npm run dev", pids: [9], output: "ready" };
  services.items = [item];
  const wrapper = mount(ServicesPanel, { global: { plugins: [pinia] } });
  await wrapper.get(".summary").trigger("click");
  expect(wrapper.get("pre").text()).toBe("ready");
  await wrapper.get(".stop").trigger("click");
  expect(kill).not.toHaveBeenCalled();
  const dialog = () => wrapper.findAllComponents(ConfirmDialog).find(component => component.props("open"))!;
  expect(dialog().props("description")).toContain("整个进程组");
  services.items = [{ ...item, startedAt: 2 }];
  dialog().vm.$emit("confirm");
  await flushPromises();
  expect(kill).not.toHaveBeenCalled();
  await wrapper.get(".stop").trigger("click");
  dialog().vm.$emit("confirm");
  await flushPromises();
  expect(kill).toHaveBeenCalledWith(item.id);
  wrapper.unmount();
});

it("uses session ownership first, then the nearest workspace for terminal services", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const { useWorkspaceStore } = await import("@/stores/workspace");
  const { useRightPanelStore } = await import("@/stores/right-panel");
  const { useAgentServicesStore } = await import("@/stores/agent-services");
  const workspaces = useWorkspaceStore();
  const chat = useChatStore();
  const panel = useRightPanelStore();
  const services = useAgentServicesStore();
  workspaces.groups = ["one", "two"].map((id, index) => ({
    id, name: id, path: index ? "/work/nested" : "/work", kind: "workspace", archived: false, pinned: false, createdAt: 0,
    sessions: [{ id, title: id, workspaceId: id, draft: "", pinned: false, archived: false, createdAt: 0, updatedAt: 0 }],
  }));
  chat.sessionId = chat.sessionWorkspaceId = "one";
  panel.bindWorkspaceScope("one", "one");
  const item = { id: "service", cwd: "/work/app", sessionId: "one", startedAt: 1, label: "Docs", command: "dev", pids: [9], output: "ready" };
  services.items = [
    item,
    { ...item, id: "other", sessionId: "two::subagent", label: "Auth" },
    { ...item, id: "nested", sessionId: "external", cwd: "/work/nested/app", label: "Console" },
  ];
  const wrapper = mount(ServicesPanel, { global: { plugins: [pinia] } });
  expect(wrapper.text()).toContain("Docs");
  expect(wrapper.text()).not.toContain("Auth");
  expect(wrapper.text()).not.toContain("Console");
  await wrapper.get(".summary").trigger("click");
  chat.sessionId = chat.sessionWorkspaceId = "two";
  panel.bindWorkspaceScope("two", "two");
  await flushPromises();
  expect(wrapper.text()).not.toContain("Docs");
  expect(wrapper.text()).toContain("Auth");
  expect(wrapper.text()).toContain("Console");
  expect(services.expandedId).toBe("");
  panel.bindWorkspaceScope("one", "one");
  expect(services.expandedId).toBe("service");
  wrapper.unmount();
});
