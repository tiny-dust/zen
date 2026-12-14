import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AppSidebar from "./AppSidebar.vue";
import ProjectSessionGroup from "./ProjectSessionGroup.vue";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";

import type { SessionRecord } from "@vela/shared";

const sessionA: SessionRecord = {
  id: "s-a",
  title: "已完成的会话 A",
  workspaceId: "ws-1",
  draft: "",
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 2,
};
const sessionB: SessionRecord = {
  id: "s-b",
  title: "会话 B",
  workspaceId: "ws-1",
  draft: "",
  pinned: false,
  archived: false,
  createdAt: 3,
  updatedAt: 4,
};

const zenMock = {
  shell: { platformInfo: async () => ({}) },
  workspace: {
    list: async () => [
      { id: "common", name: "公共区", kind: "common", archived: false, pinned: false, sessions: [] },
      {
        id: "ws-1",
        name: "项目一",
        kind: "workspace",
        path: "/tmp/ws1",
        archived: false,
        pinned: false,
        sessions: [sessionA, sessionB],
      },
    ],
    create: async () => [],
    pin: async () => [],
    rename: async () => [],
    archive: async () => [],
    remove: async () => [],
  },
  session: {
    open: async (id: string) => ({
      session: { ...(id === "s-a" ? sessionA : sessionB), title: id === "s-a" ? sessionA.title : sessionB.title },
      messages: [],
    }),
    create: async () => sessionB,
    rename: async () => {},
    setDraft: async () => {},
  },
  app: { info: async () => ({ workspaceRoot: "" }) },
  git: { info: async () => ({ repo: "", branch: "" }), status: async () => ({}) },
  agent: { onEvent: () => () => undefined, getSettings: async () => ({}), promptPresets: async () => [], listSkills: async () => [], sandboxDir: async () => "" },
};

/** 行内第一个 span 已改为行首图标，标题统一用 data-session-title 定位 */
function activeTitles(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper
    .findAll('[aria-current="true"]')
    .map((row) => row.find("[data-session-title]").text());
}

/** 选中底色 class：才是真实视觉高亮（aria-current 响应式正常不代表 class 正常） */
function selRowTitles(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper
    .findAll(".group\\/session")
    .filter((row) => row.classes().includes("bg-[var(--color-side-sel)]"))
    .map((row) => row.find("[data-session-title]").text());
}

describe("AppSidebar 会话激活高亮", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setActivePinia(createPinia());
    vi.stubGlobal("window", { ...window, vela: zenMock });
    localStorage.clear();
  });

  it("启动时未点击任何会话：无高亮行", async () => {
    const wrapper = mount(AppSidebar, {
      global: {
        plugins: [createPinia()],
        stubs: { UserBlock: true, SkillsDialog: true, McpDialog: true, Dialog: true, DialogContent: true, ConfirmDialog: true, teleport: true },
      },
      attachTo: document.body,
    });
    await flushPromises();

    expect(activeTitles(wrapper)).toEqual([]);
    wrapper.unmount();
  });

  it("点击会话 B 后高亮从 A 迁移到 B", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const wrapper = mount(AppSidebar, {
      global: {
        plugins: [pinia],
        stubs: { UserBlock: true, SkillsDialog: true, McpDialog: true, Dialog: true, DialogContent: true, ConfirmDialog: true, teleport: true },
      },
      attachTo: document.body,
    });
    await flushPromises();

    const chat = useChatStore();
    const workspace = useWorkspaceStore();
    await workspace.refresh();
    await flushPromises();

    // 模拟用户先前点击过会话 A（高亮在 A）
    await chat.loadSession(sessionA);
    await flushPromises();
    expect(activeTitles(wrapper)).toEqual(["已完成的会话 A"]);
    expect(selRowTitles(wrapper)).toEqual(["已完成的会话 A"]);

    // 手动点击会话 B（按钮里现在还有第二行状态·时间，用前缀匹配标题）
    const rowB = wrapper.findAll("button").find((btn) => btn.text().startsWith("会话 B"));
    expect(rowB).toBeTruthy();
    await rowB!.element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();

    expect(chat.sessionId).toBe("s-b");
    expect(workspace.activeId).toBe("ws-1");
    expect(activeTitles(wrapper)).toEqual(["会话 B"]);
    // 关键断言：视觉高亮 class 必须跟着点击迁移，旧会话底色清除
    expect(selRowTitles(wrapper)).toEqual(["会话 B"]);
    wrapper.unmount();
  });

  it.each(["single", "batch"])("删除当前会话（%s）后不自动创建持久会话", async (mode) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const create = vi.spyOn(zenMock.session, "create");
    const remove = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", { ...window, vela: { ...zenMock, session: { ...zenMock.session, remove } } });
    const wrapper = mount(AppSidebar, {
      global: {
        plugins: [pinia],
        stubs: { UserBlock: true, SkillsDialog: true, McpDialog: true, Dialog: true, DialogContent: true, ConfirmDialog: true, teleport: true },
      },
    });
    const workspace = useWorkspaceStore();
    await workspace.refresh();
    const chat = useChatStore();
    await chat.loadSession(sessionA);
    await flushPromises();

    const group = wrapper.findAllComponents(ProjectSessionGroup)
      .find((item) => item.props("group").id === "ws-1");
    expect(group).toBeTruthy();
    if (mode === "single") {
      // 单条删除走会话菜单：行右键 / 「更多」→「删除会话」→ 二次确认
      group!.vm.$emit("menu", sessionA, 10, 10);
      await flushPromises();
      const deleteItem = wrapper.findAll("button").find((btn) => btn.text().trim() === "删除会话");
      expect(deleteItem).toBeTruthy();
      deleteItem!.element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
    } else {
      group!.vm.$emit("batch", "delete", [sessionA, sessionB]);
    }
    await flushPromises();
    const dialogs = wrapper.findAllComponents(ConfirmDialog);
    dialogs[mode === "single" ? 0 : 2]!.vm.$emit("confirm");
    await flushPromises();

    expect(remove).toHaveBeenCalledWith(sessionA.id);
    expect(create).not.toHaveBeenCalled();
    expect(chat.sessionId).not.toBe(sessionA.id);
    expect(workspace.groups.flatMap((item) => item.sessions).map((item) => item.id)).not.toContain(sessionA.id);
    wrapper.unmount();
    create.mockRestore();
  });
});
