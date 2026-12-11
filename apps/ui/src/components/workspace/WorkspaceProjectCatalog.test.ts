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
  }, managedServices: { definitions: async () => ({ ok: true, value: [] }), list: async () => ({ ok: true, value: services.instances }) } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "workspace", sessionId: "one" }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.text()).toContain(":5173");
  expect(wrapper.text()).toContain(":5174");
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
