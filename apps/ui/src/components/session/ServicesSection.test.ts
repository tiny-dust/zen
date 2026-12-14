import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import ServicesSection from "./ServicesSection.vue";
import { useAgentServicesStore } from "@/stores/agent-services";
import { useChatStore } from "@/stores/chat";
import { useManagedServicesStore } from "@/stores/managed-services";
import { useRightPanelStore } from "@/stores/right-panel";
import { useAgentProcessesStore } from "@/stores/agent-processes";

let pinia: ReturnType<typeof createPinia>;
afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals(); });
it("hides the optional background section while empty and groups a long command under a single heading", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const chat = useChatStore(); chat.sessionId = "current";
  const wrapper = mount(ServicesSection, { global: { plugins: [pinia] } });
  expect(wrapper.find("section").exists()).toBe(false);
  const processes = useAgentProcessesStore(); processes.ensureSession("current");
  processes.noteToolStart("current", "dev-command", "runTerminal", { command: "pnpm dev" });
  await flushPromises();
  expect(wrapper.text()).toContain("后台进程");
  expect(wrapper.text()).toContain("pnpm dev");
  expect(wrapper.findAll('[data-environment-section="background"]').length).toBe(1);
  processes.ensureSession("other"); chat.sessionId = "other";
  await flushPromises();
  expect(wrapper.find("section").exists()).toBe(false);
  wrapper.unmount();
});
it("shows workspace shared services alongside current session terminal processes", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const chat = useChatStore(); chat.sessionId = "current"; chat.sessionWorkspaceId = "workspace";
  useAgentServicesStore().items = [
    { id: "legacy-current", sessionId: "current", label: "My terminal", command: "node a.js", cwd: "/workspace", startedAt: 1, pids: [1] },
    { id: "legacy-other", sessionId: "other", label: "Other terminal", command: "node b.js", cwd: "/workspace", startedAt: 1, pids: [2] },
  ];
  const managed = (id: string, consumers: string[]) => ({ id, definitionId: id, workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace", name: id, command: "node server.js", status: "ready", ports: [], pids: [3], creatorSessionId: "other", consumers, output: "ready", startedAt: 1, configurationKey: "v1" });
  vi.stubGlobal("vela", { managedServices: { list: async () => ({ ok: true, value: [managed("Shared auth", ["current", "other", "keepalive:shared"]), managed("Other auth", ["other"]), { ...managed("My retained service", ["keepalive:retained"]), creatorSessionId: "current" }] }), onChange: () => () => {} } });
  const wrapper = mount(ServicesSection, { global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.text()).toContain("My terminal");
  expect(wrapper.text()).toContain("Shared auth");
  expect(wrapper.text()).not.toContain("Other terminal");
  expect(wrapper.text()).toContain("Other auth");
  expect(wrapper.text()).toContain("My retained service");
  expect(wrapper.findAll("button").find((button) => button.text().includes("Shared auth"))?.text()).toContain("· 2");
  await wrapper.findAll("button").find((button) => button.text().includes("Shared auth"))?.trigger("click");
  expect(useManagedServicesStore().focusedId).toBe("Shared auth");
  expect(useRightPanelStore().activeTab?.kind).toBe("services");
  wrapper.unmount();
});

it("does not repeat a terminated service generation after restart in environment information", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const chat = useChatStore(); chat.sessionId = "current"; chat.sessionWorkspaceId = "workspace";
  const base = { definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace", command: "node server.js", ports: [], pids: [3], creatorSessionId: "current", consumers: ["current"], output: "ready", configurationKey: "v1" };
  vi.stubGlobal("vela", { managedServices: { list: async () => ({ ok: true, value: [
    { ...base, id: "old", name: "Auth old generation", status: "exited", startedAt: 1 },
    { ...base, id: "new", name: "Auth current generation", status: "ready", startedAt: 2 },
  ] }), onChange: () => () => {} } });
  const wrapper = mount(ServicesSection, { global: { plugins: [pinia] } }); await flushPromises();
  expect(wrapper.text()).not.toContain("Auth old generation");
  expect(wrapper.text()).toContain("Auth current generation");
  wrapper.unmount();
});
