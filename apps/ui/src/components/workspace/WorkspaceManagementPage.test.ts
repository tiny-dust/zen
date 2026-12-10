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
  vi.stubGlobal("zen", { workspaceManagement: { overview } });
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
  vi.stubGlobal("zen", { workspaceManagement: { overview: async () => ({ ...snapshot(), changes: [{ ...change, executionPath: "/private/auth" }], isolations: [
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
  vi.stubGlobal("zen", { workspaceManagement: { overview }, managedServices: { definitions: async () => ({ ok: true, value: [] }), list, onChange: () => () => {} } });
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
  vi.stubGlobal("zen", { workspaceManagement: { overview: async () => ({ ...snapshot(), sessions: [] }) } });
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
  vi.stubGlobal("zen", { workspaceManagement: { overview } });
  const wrapper = render(); await flushPromises(); await vi.advanceTimersByTimeAsync(2500);
  expect(overview).toHaveBeenCalledTimes(2); expect(useWorkspaceManagementStore().loading).toBe(false);
  await vi.advanceTimersByTimeAsync(5000); expect(overview).toHaveBeenCalledTimes(2);
  resolve(snapshot()); await flushPromises(); hidden = true;
  await vi.advanceTimersByTimeAsync(2500); expect(overview).toHaveBeenCalledTimes(2);
  wrapper.unmount(); await vi.advanceTimersByTimeAsync(5000); expect(overview).toHaveBeenCalledTimes(2);
});

it("uses a compact embedded header without leaving-chat navigation", async () => {
  setup(); vi.stubGlobal("zen", { workspaceManagement: { overview: async () => snapshot() } });
  const wrapper = mount(WorkspaceManagementPage, { props: { workspaceId: "workspace", embedded: true }, global: { plugins: [pinia] } });
  await flushPromises();
  expect(wrapper.classes()).toContain("wm-embedded");
  expect(wrapper.find('[aria-label="返回对话"]').exists()).toBe(false);
  expect(wrapper.find('[aria-label="刷新"]').exists()).toBe(true);
  expect(wrapper.find('[data-testid="tab-services"]').exists()).toBe(true);
  expect(wrapper.find('[data-testid="tab-changes"]').exists()).toBe(true);
  wrapper.unmount();
});
