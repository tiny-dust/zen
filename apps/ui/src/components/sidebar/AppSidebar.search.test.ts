import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AppSidebar from "./AppSidebar.vue";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";

import type { SessionRecord } from "@vela/shared";

/** 归属公共区的命中会话（workspaceId=null） */
const commonHit: SessionRecord = {
  id: "s-hit",
  title: "Vue 调试记录",
  workspaceId: null,
  draft: "",
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 2,
};
/** 归属工作区 ws-1 的命中会话（验证组名小字） */
const workspaceHit: SessionRecord = {
  ...commonHit,
  id: "s-hit-ws",
  title: "项目里的泛型讨论",
  workspaceId: "ws-1",
};

const search = vi.fn(async () => [workspaceHit, commonHit]);

const zenMock = {
  shell: { platformInfo: async () => ({}) },
  workspace: {
    list: async () => [
      { id: "common", name: "公共区", kind: "common", archived: false, pinned: false, sessions: [commonHit] },
      {
        id: "ws-1",
        name: "项目一",
        kind: "workspace",
        path: "/tmp/ws1",
        archived: false,
        pinned: false,
        sessions: [workspaceHit],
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
      session: { ...(id === "s-hit" ? commonHit : workspaceHit) },
      messages: [],
    }),
    create: async () => workspaceHit,
    search,
    rename: async () => {},
    setDraft: async () => {},
  },
  app: { info: async () => ({ workspaceRoot: "" }) },
  git: { info: async () => ({ repo: "", branch: "" }), status: async () => ({}) },
  agent: { onEvent: () => () => undefined, getSettings: async () => ({}), promptPresets: async () => [], listSkills: async () => [], sandboxDir: async () => "" },
};

/** 等过 200ms 防抖窗口再 flush 微任务 */
async function settleDebounce() {
  await new Promise((resolve) => setTimeout(resolve, 250));
  await flushPromises();
}

async function mountSidebar() {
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
  const workspace = useWorkspaceStore();
  await workspace.refresh();
  await flushPromises();
  return wrapper;
}

describe("AppSidebar 会话搜索", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal("vela", zenMock);
    search.mockClear();
    localStorage.clear();
  });

  it("输入关键词：会话区切换为结果列表，显示标题与所属组名小字", async () => {
    const larkHit = { ...workspaceHit, source: "lark" as const };
    search.mockResolvedValueOnce([larkHit, commonHit]);
    const wrapper = await mountSidebar();

    const input = wrapper.find('input[aria-label="搜索会话"]');
    expect(input.exists()).toBe(true);
    await input.setValue("调试");
    await settleDebounce();

    expect(search).toHaveBeenCalledWith("调试", 30);
    // 原分区隐藏（公共区/工作区组头消失），搜索结果出现
    expect(wrapper.text()).not.toContain("工作区");
    expect(wrapper.text()).toContain("Vue 调试记录");
    expect(wrapper.findAll("[data-session-source]")).toHaveLength(1);
    expect(wrapper.get('[data-session-source="lark"]').text()).toBe("飞书");
    // 组名小字：公共区命中显示「公共区」，工作区命中显示「项目一」
    expect(wrapper.text()).toContain("项目一");
    expect(wrapper.text()).toContain("公共区");
    wrapper.unmount();
  });

  it("状态筛选同时约束搜索与回车打开，收起筛选面板后仍可清除", async () => {
    const wrapper = await mountSidebar();
    const input = wrapper.get('input[aria-label="搜索会话"]');
    await input.setValue("调试");
    await settleDebounce();
    const filter = wrapper.get('[data-section-action="filter"]');
    await filter.trigger("click");
    await wrapper.findAll("#sidebar-session-filter button")[1]!.trigger("click");
    expect(wrapper.text()).not.toContain("Vue 调试记录");
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(useChatStore().sessionId).not.toBe(workspaceHit.id);
    await filter.trigger("click");
    await wrapper.findAll("button").find(button => button.text().includes("×"))!.trigger("click");
    expect(wrapper.text()).toContain("Vue 调试记录");
    wrapper.unmount();
  });

  it("点击结果直接打开该会话", async () => {
    const wrapper = await mountSidebar();
    const input = wrapper.find('input[aria-label="搜索会话"]');
    await input.setValue("调试");
    await settleDebounce();

    const chat = useChatStore();
    const workspace = useWorkspaceStore();
    const row = wrapper.findAll("button").find((btn) => btn.text().includes("Vue 调试记录"));
    expect(row).toBeTruthy();
    await row!.trigger("click");
    await flushPromises();

    expect(chat.sessionId).toBe("s-hit");
    expect(workspace.activeId).toBe("common");
    wrapper.unmount();
  });

  it("无结果显示「未找到匹配会话」", async () => {
    search.mockResolvedValueOnce([]);
    const wrapper = await mountSidebar();
    const input = wrapper.find('input[aria-label="搜索会话"]');
    await input.setValue("不存在的词");
    await settleDebounce();

    expect(wrapper.text()).toContain("未找到匹配会话");
    wrapper.unmount();
  });

  it("纯空格不触发查询，保持原会话分区", async () => {
    const wrapper = await mountSidebar();
    const input = wrapper.find('input[aria-label="搜索会话"]');
    await input.setValue("   ");
    await settleDebounce();

    expect(search).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("公共区");
    expect(wrapper.text()).toContain("工作区");
    wrapper.unmount();
  });

  it("Esc 清空关键词，恢复原会话分区", async () => {
    const wrapper = await mountSidebar();
    const input = wrapper.find('input[aria-label="搜索会话"]');
    await input.setValue("调试");
    await settleDebounce();
    expect(wrapper.text()).toContain("Vue 调试记录");

    await input.trigger("keydown", { key: "Escape" });
    await flushPromises();

    expect((input.element as HTMLInputElement).value).toBe("");
    expect(wrapper.text()).toContain("公共区");
    expect(wrapper.text()).toContain("工作区");
    wrapper.unmount();
  });
  it("搜索失败可重试，方向键在输入框和结果间移动，输入法确认不打开会话", async () => {
    search.mockRejectedValueOnce(new Error("offline"));
    const wrapper = await mountSidebar();
    const input = wrapper.get('#sidebar-session-search');
    await input.setValue("Vue");
    expect(wrapper.get('[role=status]').text()).toContain("正在搜索");
    await settleDebounce();
    await wrapper.get('[role=alert] button').trigger("click");
    await flushPromises();
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    expect(useChatStore().sessionId).not.toBe(workspaceHit.id);
    await input.trigger("keydown", { key: "ArrowDown" });
    const rows = wrapper.findAll('ul[aria-label="搜索结果"] button');
    expect(document.activeElement).toBe(rows[0]!.element);
    await rows[0]!.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]!.element);
    await rows[1]!.trigger("keydown", { key: "Escape" });
    expect(document.activeElement).toBe(input.element);
    expect(wrapper.find('ul[aria-label="搜索结果"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("新关键词防抖期间旧响应不可展示或通过回车误打开", async () => {
    let reply!: (items: SessionRecord[]) => void;
    search.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    const wrapper = await mountSidebar();
    const input = wrapper.get('#sidebar-session-search');
    await input.setValue("旧");
    await settleDebounce();
    await input.setValue("新");
    reply([commonHit]);
    await flushPromises();
    expect(wrapper.text()).not.toContain(commonHit.title);
    await settleDebounce();
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(useChatStore().sessionId).toBe(workspaceHit.id);
    wrapper.unmount();
  });

});
