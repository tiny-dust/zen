import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import TaskListSection from "./TaskListSection.vue";
import { useSessionInfoStore } from "@/stores/session-info";
import SessionInfoPanel from "./SessionInfoPanel.vue";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";

const render = () => mount(SessionInfoPanel, {
  global: {
    stubs: {
      SessionChangesSection: { template: '<section data-environment-section="changes">更改</section>' },
      EnvInfoSection: { template: '<section data-environment-section="actions">工作区管理 导出会话</section>' },
      TaskListSection: { template: '<section data-environment-section="tasks">任务清单</section>' },
      ReferencesSection: { template: '<section data-environment-section="references">参考</section>' },
      ServicesSection: { template: '<section data-environment-section="background">后台进程</section>' },
      AgentsSection: { template: '<section data-environment-section="agents">子 Agent</section>' },
      TeamDiscussionSection: { template: '<section data-environment-section="team">团队讨论</section>' },
    },
  },
});

describe("session environment card", () => {
  it("keeps the requested sections without a work-status block", () => {
    useChatStore().messages = [];
    const wrapper = render();
    expect(wrapper.findAll('[data-environment-section]').map((section) => section.attributes("data-environment-section"))).toEqual([
      "changes", "trace", "tasks", "references", "background", "agents", "team", "actions",
    ]);
    expect(wrapper.text()).toContain("0 轮 · 0 工具");
    wrapper.unmount();
  });
  it("opens the trace beside the chat and supports the embedded card", async () => {
    const wrapper = render();
    await wrapper.setProps({ embedded: true });
    await wrapper.get('button[data-environment-section="trace"]').trigger("click");
    expect(useRightPanelStore().activeTab?.kind).toBe("trace");
    wrapper.unmount();
  });
  it("keeps the task list open when switching versions and exposes its real toggle state", async () => {
    const info = useSessionInfoStore();
    info.ensureSession("task-session");
    info.applyTasksUpdated("task-session", 1, [{ id: "a", label: "first", done: true }]);
    info.applyTasksUpdated("task-session", 2, [{ id: "b", label: "second", done: false }]);
    const wrapper = mount(TaskListSection);
    const header = wrapper.get(".sec-head button");
    await wrapper.get('[role="group"] button').trigger("click");
    expect(header.attributes("aria-expanded")).toBe("true");
    expect(wrapper.get('[aria-pressed="true"]').text()).toBe("v1");
    expect(wrapper.get("li").text()).toContain("first");
    await header.trigger("click");
    expect(header.attributes("aria-expanded")).toBe("false");
    expect(wrapper.find("li").exists()).toBe(false);
    wrapper.unmount();
  });
  it("pins the footer outside the scroll body", () => {
    const wrapper = render();
    expect(wrapper.find(".rail-scroll [data-environment-section='actions']").exists()).toBe(false);
    expect(wrapper.find(".docked-rail > [data-environment-section='actions']").exists()).toBe(true);
    wrapper.unmount();
  });
});
