import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";

import SessionRow from "./SessionRow.vue";
import AppSidebar from "./AppSidebar.vue";
import { i18n } from "@/locales";
import { useSessionStatusStore } from "@/stores/session-status";
import { useWorkspaceStore } from "@/stores/workspace";

import type { SessionRecord } from "@vela/shared";

/**
 * 左侧导航层级与常显入口（对齐 Antumi）：
 * 会话分区头三个图标常显；公共区 / 工作区区块头同级；项目是工作区子级；会话再下一层。
 */
const t = i18n.global.t;

function sessionOf(patch: Partial<SessionRecord> & { id: string }): SessionRecord {
  return {
    title: patch.id,
    workspaceId: null,
    draft: "",
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: Date.now() - 60_000,
    ...patch,
  };
}

const runningSession = sessionOf({ id: "s-run", title: "跑着的会话" });
const idleSession = sessionOf({ id: "s-idle", title: "空闲的会话" });

const zenMock = {
  shell: { platformInfo: async () => ({}) },
  workspace: {
    list: async () => [
      {
        id: "common",
        name: "公共区",
        kind: "common",
        path: null,
        archived: false,
        pinned: false,
        sessions: [runningSession, idleSession],
      },
      {
        id: "ws-1",
        name: "项目一",
        kind: "workspace",
        path: "/tmp/ws1",
        archived: false,
        pinned: false,
        sessions: [sessionOf({ id: "s-ws", title: "项目里的会话", workspaceId: "ws-1" })],
      },
    ],
    create: async () => [],
    pin: async () => [],
    rename: async () => [],
    archive: async () => [],
    remove: async () => [],
  },
  session: { search: async () => [], rename: async () => {}, setDraft: async () => {}, create: async () => ({}) },
  app: { info: async () => ({ workspaceRoot: "" }) },
  git: { info: async () => ({ repo: "", branch: "" }), status: async () => ({}) },
  agent: {
    onEvent: () => () => undefined,
    getSettings: async () => ({}),
    promptPresets: async () => [],
    listSkills: async () => [],
    sandboxDir: async () => "",
  },
  mcp: { list: async () => [] },
};

async function mountSidebar(pinia: ReturnType<typeof createPinia>) {
  const wrapper = mount(AppSidebar, {
    global: {
      plugins: [pinia, i18n],
      stubs: {
        UserBlock: true,
        SkillsDialog: true,
        McpDialog: true,
        SchedulerDialog: true,
        FeaturesDialog: true,
        Dialog: true,
        DialogContent: true,
        ConfirmDialog: true,
        teleport: true,
      },
    },
    attachTo: document.body,
  });
  await flushPromises();
  // 拉一次侧栏数据（公共区 / 项目 / 会话都来自这里）
  await useWorkspaceStore(pinia).refresh();
  await flushPromises();
  return wrapper;
}

describe("AppSidebar 会话分区头与层级", () => {
  let pinia: ReturnType<typeof createPinia>;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    // 直接挂到真实 window 上：整体替换会丢掉 Event 构造函数，trigger 会炸
    (window as unknown as { vela: unknown }).vela = zenMock;
    localStorage.clear();
  });

  it("搜索 / 筛选 / 新建三个入口常显（非悬停也在 DOM，且不靠 opacity-0）", async () => {
    const wrapper = await mountSidebar(pinia);

    for (const action of ["search", "filter", "new-session"]) {
      const button = wrapper.find(`[data-section-action="${action}"]`);
      expect(button.exists()).toBe(true);
      expect(button.attributes("aria-label")).toBeTruthy();
      expect(button.classes()).not.toContain("opacity-0");
    }

    // 搜索框本身即为搜索入口
    expect(wrapper.find(`input[aria-label="${t("sidebar.searchSessions")}"]`).exists()).toBe(true);
    wrapper.unmount();
  });

  it("会话与工作区的新建按钮复用相同的线条加号和 24px 命中区", async () => {
    const wrapper = await mountSidebar(pinia);
    const buttons = wrapper.findAll(`button[aria-label="${t("sidebar.newSession")}"], button[aria-label="${t("sidebar.newWorkspace")}"]`);
    expect(buttons.length).toBeGreaterThan(2);
    for (const button of buttons) {
      expect(button.find('[data-sidebar-icon="add"]').exists()).toBe(true);
      expect(button.classes()).toContain("size-6");
    }
    wrapper.unmount();
  });

  it("沿用上版分组：会话仍按分组渲染，且不是两行式", async () => {
    const wrapper = await mountSidebar(pinia);
    const rows = wrapper.findAllComponents({ name: "SessionRow" });
    expect(rows.length).toBeGreaterThanOrEqual(2);
    // 上版是单行式：没有独立的「状态 · 时间」第二行
    expect(wrapper.findAll("[data-session-meta]")).toHaveLength(0);
    wrapper.unmount();
  });

  it("筛选只按真实运行态过滤，无结果时给空态而不是编造会话", async () => {
    useSessionStatusStore(pinia).set(runningSession.id, "running");
    const wrapper = await mountSidebar(pinia);

    await wrapper.find('[data-section-action="filter"]').trigger("click");
    const group = wrapper.find(`[role="group"][aria-label="${t("sidebar.filter")}"]`);
    expect(group.exists()).toBe(true);

    const runningChip = group.findAll("button").find((chip) => chip.text() === t("sidebar.running"));
    expect(runningChip).toBeTruthy();
    await runningChip!.trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("跑着的会话");
    expect(wrapper.text()).not.toContain("空闲的会话");
    expect(wrapper.text()).not.toContain("项目里的会话");

    const failedChip = group.findAll("button").find((chip) => chip.text() === t("sidebar.filterFailed"));
    await failedChip!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain(t("sidebar.filterEmpty"));
    wrapper.unmount();
  });
});

describe("SessionRow 两行式与会话选中态", () => {
  let pinia: ReturnType<typeof createPinia>;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    localStorage.clear();
  });

  it("会话行单行式：标题截断并带 title，不再有独立的状态·时间第二行", () => {
    useSessionStatusStore(pinia).set("s-run", "running");
    const session = sessionOf({ id: "s-run", title: "一个非常长的会话标题".repeat(6) });
    const wrapper = mount(SessionRow, {
      props: { session, active: false },
      global: { plugins: [pinia] },
    });

    expect(wrapper.find("[data-session-meta]").exists()).toBe(false);
    const title = wrapper.find("[data-session-title]");
    expect(title.classes()).toContain("truncate");
    expect(title.attributes("title")).toBe(session.title);
    wrapper.unmount();
  });

  it("来源保留在标题按钮内，待确认和批量选择仍能独立操作", async () => {
    useSessionStatusStore(pinia).set("s-auto", "needs_action");
    const session = { ...sessionOf({ id: "s-auto", title: "每日构建".repeat(50) }), source: "automation" as const };
    const wrapper = mount(SessionRow, { props: { session, active: false }, global: { plugins: [pinia] } });
    expect(wrapper.get("[data-session-title]").text()).toBe(session.title);
    expect(wrapper.get('[role="status"]').text()).toBe(t("sidebar.pendingConfirm"));
    const badge = wrapper.get('[data-session-source="automation"]');
    await badge.trigger("click");
    expect(wrapper.emitted("open")).toHaveLength(1);
    await wrapper.setProps({ batchMode: true });
    await badge.trigger("click");
    expect(wrapper.emitted("toggle-select")).toHaveLength(1);
    expect(wrapper.emitted("open")).toHaveLength(1);
    wrapper.unmount();
  });

  it("当前选中行常显「更多」，未选中行默认隐藏", () => {
    const session = sessionOf({ id: "s-1", title: "会话一" });
    const active = mount(SessionRow, {
      props: { session, active: true },
      global: { plugins: [pinia] },
    });
    expect(active.find(".group\\/session").classes()).toContain("bg-[var(--color-side-sel)]");

    const inactive = mount(SessionRow, {
      props: { session, active: false },
      global: { plugins: [pinia] },
    });
    expect(inactive.get('[data-session-actions]').classes()).toContain("invisible");
    active.unmount();
    inactive.unmount();
  });

  it("运行状态在行尾，与悬浮/聚焦操作共用尾部位置而不常驻占用标题宽度", () => {
    useSessionStatusStore(pinia).set("s-run", "running");
    const wrapper = mount(SessionRow, { props: { session: runningSession, active: false }, global: { plugins: [pinia] } });
    const title = wrapper.get("[data-session-title]").element;
    const tail = wrapper.get("[data-session-default-tail]");
    const loading = tail.get('[data-sidebar-icon="loading"]');
    expect(title.compareDocumentPosition(loading.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tail.classes()).toContain("group-hover/session:hidden");
    expect(tail.classes()).toContain("group-focus-within/session:hidden");
    const actions = wrapper.get("[data-session-actions]");
    expect(actions.classes()).toContain("absolute");
    expect(actions.classes()).toContain("group-focus-within/session:visible");
    expect(actions.findAll("button").map(button => button.attributes("aria-label"))).toEqual([t("sidebar.pin"), t("sidebar.moreActions")]);
    for (const button of actions.findAll("button")) {
      expect(button.classes()).toContain("size-6");
      expect(button.get("svg").classes()).toContain("size-4");
    }
    expect(wrapper.get('[role="status"]').text()).toContain(t("sidebar.running"));
    wrapper.unmount();
  });
});
