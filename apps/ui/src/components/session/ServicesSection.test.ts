import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import ServicesSection from "./ServicesSection.vue";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { toast } from "@/components/ui/toast";
import { useAgentServicesStore } from "@/stores/agent-services";
import { useChatStore } from "@/stores/chat";
import { useManagedServicesStore } from "@/stores/managed-services";
import { useRightPanelStore } from "@/stores/right-panel";
import { useAgentProcessesStore } from "@/stores/agent-processes";

let pinia: ReturnType<typeof createPinia>;
afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("removes the confirmed generations once and reports only verified success", async () => {
  pinia = createPinia(); setActivePinia(pinia);
  const chat = useChatStore(); chat.sessionId = "current"; chat.sessionWorkspaceId = "workspace";
  const base = { id: "old", name: "Console", definitionId: "console", workspaceId: "workspace", cwd: "/work/ui",
    command: "pnpm dev", status: "failed", pids: [] as number[], consumers: [], startedAt: 1 };
  const other = { ...base, id: "other", name: "Other", cwd: "/work/other" };
  const latest = { ...base, id: "latest", status: "exited", ownership: "external", pids: [1234], startedAt: 2 };
  let records = [base, latest, other];
  let finish!: () => void;
  const acknowledge = vi.fn()
    .mockResolvedValueOnce({ ok: false, code: "conflict", error: "仍在使用" })
    .mockResolvedValueOnce({ ok: true })
    .mockImplementationOnce(() => new Promise(resolve => {
      finish = () => { records = [other]; resolve({ ok: true }); };
    }));
  vi.stubGlobal("vela", { managedServices: {
    list: async () => ({ ok: true, value: records }), onChange: () => () => {}, acknowledge,
  } });
  const ok = vi.spyOn(toast, "ok");
  const error = vi.spyOn(toast, "err");
  const wrapper = mount(ServicesSection, { global: { plugins: [pinia] } });
  await flushPromises();
  async function confirmDeletion() {
    await wrapper.get('[aria-label="移除记录 Console"]').trigger("click");
    const dialog = wrapper.getComponent(ConfirmDialog);
    expect(dialog.props("description")).toContain("2 条已结束记录");
    dialog.vm.$emit("confirm");
    await flushPromises();
  }
  await confirmDeletion();
  expect(error).toHaveBeenCalledWith("仍在使用");
  expect(wrapper.text()).toContain("Console");
  await confirmDeletion();
  expect(error).toHaveBeenCalledTimes(2);
  await confirmDeletion();
  expect(ok).not.toHaveBeenCalled();
  expect(wrapper.getComponent(ConfirmDialog).props("pending")).toBe(true);
  expect(acknowledge).toHaveBeenLastCalledWith({ instanceId: "latest", workspaceId: "workspace", completedIds: ["old", "latest"] });
  finish(); await flushPromises();
  expect(ok).toHaveBeenCalledTimes(1);
  expect(wrapper.text()).not.toContain("Console");
  expect(wrapper.text()).toContain("Other");
  wrapper.unmount();
});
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
