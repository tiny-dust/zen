import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";

import SessionRow from "./SessionRow.vue";
import AppSidebar from "./AppSidebar.vue";
import { i18n } from "@/locales";
import { useSessionStatusStore } from "@/stores/session-status";
import { useWorkspaceStore } from "@/stores/workspace";

import type { SessionRecord } from "@zen/shared";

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
    (window as unknown as { zen: unknown }).zen = zenMock;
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

    // 搜索框默认展开，入口与输入框并存
    expect(wrapper.find(`input[aria-label="${t("sidebar.searchSessions")}"]`).exists()).toBe(true);
    wrapper.unmount();
  });

  it("公共区与工作区区块头同级，项目缩进一级，会话再深一级", async () => {
    const wrapper = await mountSidebar(pinia);

    const zones = wrapper.findAll('[data-level="zone"]');
    // 公共区 / 工作区 / 已归档三个区块头
    expect(zones).toHaveLength(3);
    for (const zone of zones) {
      expect(zone.classes()).toContain("h-8");
    }

    const project = wrapper.find('[data-level="project"]');
    expect(project.exists()).toBe(true);
    // 项目行容器比区块头多一层左侧缩进
    expect(project.element.parentElement?.className).toContain("pl-5");

    const sessionLevels = wrapper.findAll('[data-level="session"]');
    expect(sessionLevels.length).toBeGreaterThanOrEqual(2);
    // 公共区下的会话：12px 缩进；项目下的会话：24px，明显更深
    expect(sessionLevels[0]!.classes()).toContain("pl-3");
    expect(sessionLevels[1]!.classes()).toContain("pl-6");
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
    expect(inactive.find(`button[aria-label="${t("sidebar.moreActions")}"]`).classes()).toContain("opacity-0");
    active.unmount();
    inactive.unmount();
  });
});
