import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";

import { i18n } from "@/locales";
import { openSessionById } from "@/lib/open-session";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";
import { useSessionStatusStore } from "@/stores/session-status";
import { toast } from "@/components/ui/toast";
import OpenWithButton from "./OpenWithButton.vue";
import SessionSwitcher from "./SessionSwitcher.vue";
import SystemInfoButton from "./SystemInfoButton.vue";
import type { WorkspaceGroup } from "@vela/shared";

vi.mock("@/lib/open-session", () => ({ openSessionById: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ toast: { err: vi.fn() } }));

function setup() {
  const workspaces = useWorkspaceStore();
  workspaces.groups = ["alpha", "beta"].map(id => ({
    id, name: id, path: "/dev/" + id,
    sessions: [{ id, title: "同名会话", workspaceId: id, updatedAt: 1 }],
  })) as WorkspaceGroup[];
  workspaces.activeId = "alpha";
  const chat = useChatStore();
  chat.sessionId = chat.sessionWorkspaceId = "alpha";
  return { chat, workspaces };
}

async function choose(trigger: HTMLElement, caption: string) {
  trigger.click();
  await flushPromises();
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent?.includes(caption));
  expect(item).toBeDefined();
  item!.click();
  await flushPromises();
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("同名会话展示工作区，切换失败保留旧项目，成功后才更新活动工作区", async () => {
  const { chat, workspaces } = setup();
  const load = vi.spyOn(chat, "loadSession").mockResolvedValue(undefined);
  const wrapper = mount(SessionSwitcher, { attachTo: document.body });
  const trigger = wrapper.get<HTMLButtonElement>("button").element;
  await choose(trigger, "beta");
  expect(workspaces.activeId).toBe("alpha");
  expect(toast.err).toHaveBeenCalledWith(i18n.global.t("shell.switchFailed"));
  load.mockImplementationOnce(async record => {
    chat.sessionId = record.id;
    chat.sessionWorkspaceId = record.workspaceId!;
  });
  await choose(trigger, "beta");
  expect(workspaces.activeId).toBe("beta");
  expect(chat.sessionId).toBe("beta");
  wrapper.unmount();
});

it("运行中 Agent 可从状态菜单直达对应会话", async () => {
  setup();
  useSessionStatusStore().set("beta", "running");
  vi.mocked(openSessionById).mockResolvedValue(true);
  const wrapper = mount(SystemInfoButton, { attachTo: document.body });
  await choose(wrapper.get<HTMLButtonElement>("button").element, "同名会话");
  expect(openSessionById).toHaveBeenCalledWith("beta");
  wrapper.unmount();
});

it("应用菜单只在成功后更新应用名，失败时显示原因并保留上次选择", async () => {
  setup();
  const openWith = vi.fn().mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, error: "无法访问目录" });
  vi.stubGlobal("vela", { shell: {
    listOpeners: async () => [{ id: "files", label: "Files" }, { id: "editor", label: "Editor" }],
    openWith,
  } });
  const wrapper = mount(OpenWithButton, { attachTo: document.body });
  await flushPromises();
  const trigger = wrapper.get<HTMLButtonElement>("button").element;
  expect(trigger.textContent).toContain("Files");
  await choose(trigger, "Editor");
  expect(openWith).toHaveBeenCalledWith("editor", "/dev/alpha");
  expect(trigger.textContent).toContain("Editor");
  await choose(trigger, "Files");
  expect(toast.err).toHaveBeenCalledWith("无法访问目录");
  expect(trigger.textContent).toContain("Editor");
  wrapper.unmount();
});
