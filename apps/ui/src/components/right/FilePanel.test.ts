import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import FilePanel from "./FilePanel.vue";
import { useChatStore } from "@/stores/chat";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";
import { useWorkspaceStore } from "@/stores/workspace";

afterEach(() => { vi.unstubAllGlobals(); });

async function explorer(listFiles: () => Promise<unknown>, root?: () => Promise<string>) {
  const chat = useChatStore();
  chat.sessionWorkspaceId = "workspace";
  chat.sessionId = "saved";
  useWorkspaceStore().groups = [{
    id: "workspace", name: "Workspace", path: "/source", kind: "workspace", archived: false,
    pinned: false, createdAt: 1, sessions: [],
  }];
  vi.stubGlobal("vela", { workspace: { listFiles }, session: { root } });
  const wrapper = mount(FilePanel, {
    global: { stubs: { SessionChangesSection: true, FileViewer: true } },
  });
  await flushPromises();
  return wrapper;
}

it("opens the folders for nested search results temporarily and keeps room for a file preview", async () => {
  const wrapper = await explorer(async () => [{ path: "src/pages/home.vue", isDir: false }, { path: "readme.md", isDir: false }]);
  const input = wrapper.get('input[type="search"]');
  expect(wrapper.text()).not.toContain("home.vue");
  await input.setValue("HOME");
  await flushPromises();
  expect(wrapper.text()).toContain("home.vue");
  expect(wrapper.text()).not.toContain("readme.md");
  await input.trigger("keydown", { key: "Escape" });
  await flushPromises();
  expect(wrapper.text()).not.toContain("home.vue");
  expect(wrapper.find("session-changes-section-stub").exists()).toBe(true);
  await wrapper.findAll("button").find(item => item.text().includes("readme.md"))!.trigger("click");
  expect(wrapper.find("session-changes-section-stub").exists()).toBe(false);
  expect(wrapper.get('[data-slot="resizable-panel-group"]').attributes("data-orientation")).toBe("vertical");
  vi.stubGlobal("innerWidth", 1600);
  useLayoutStore().setRightWidth(650);
  await wrapper.vm.$nextTick();
  expect(wrapper.get('[data-slot="resizable-panel-group"]').attributes("data-orientation")).toBe("horizontal");
  await wrapper.get('[aria-label="关闭文件预览"]').trigger("click");
  expect(wrapper.find("session-changes-section-stub").exists()).toBe(true);
  wrapper.unmount();
});

it("waits for the session root before revealing a file and reports a recoverable list failure", async () => {
  let ready!: (path: string) => void;
  const pending = new Promise<string>(resolve => { ready = resolve; });
  const list = vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'files': Error: WORKSPACE_DIRECTORY_DENIED"))
    .mockResolvedValue([{ path: "index.ts", isDir: false }]);
  useRightPanelStore().revealFile("/copy/index.ts:8");
  const wrapper = await explorer(list, () => pending);
  expect(list).not.toHaveBeenCalled();
  ready("/copy");
  await flushPromises();
  expect(list).toHaveBeenCalledTimes(1);
  expect(wrapper.text()).not.toContain("Error invoking");
  expect(wrapper.text()).toContain("无法访问工作区目录");
  await wrapper.get('[aria-label="刷新文件列表"]').trigger("click");
  await flushPromises();
  expect(list).toHaveBeenCalledTimes(2);
  expect(wrapper.get("file-viewer-stub").attributes()).toMatchObject({ path: "index.ts", root: "/copy", line: "8" });
  wrapper.unmount();
});
