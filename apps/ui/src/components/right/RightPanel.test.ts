import { shallowMount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

import RightPanel from "@/components/right/RightPanel.vue";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";

const chatState = vi.hoisted(() => ({ sessionId: "session-A", sessionWorkspaceId: "" }));
vi.mock("@/stores/chat", async () => {
  const { reactive } = await import("vue");
  const store = reactive(chatState);
  return { useChatStore: () => store };
});
beforeEach(() => {
  const chat = useChatStore();
  chat.sessionId = "session-A";
  chat.sessionWorkspaceId = "";
});
vi.mock("@/stores/browser", () => ({ useBrowserStore: () => ({ status: { pip: false, pipHidden: false }, syncStatus: vi.fn(), reconcileView: vi.fn() }) }));

describe("RightPanel 面板本体", () => {
  it("只渲染当前标签的内容，不再重复标签条", async () => {
    const panel = useRightPanelStore();
    panel.ensureTab("errors");
    const wrapper = shallowMount(RightPanel);
    const content = wrapper.get('[role="tabpanel"]');

    expect(content.attributes("id")).toBe(`panel-content-${panel.activeId}`);
    expect(wrapper.find('[role="tablist"]').exists()).toBe(false);
    expect(wrapper.find("#panel-content-errors").exists()).toBe(true);

    wrapper.unmount();
  });
});

it("shows session context and file tools in the same panel, one at a time", async () => {
  const panel = useRightPanelStore();
  panel.ensureTab("environment");
  const wrapper = shallowMount(RightPanel);
  expect(wrapper.get('[role="tabpanel"]').attributes("aria-labelledby")).toBe("panel-tab-environment");
  expect(wrapper.findComponent({ name: "SessionInfoPanel" }).exists()).toBe(true);
  panel.ensureTab("files");
  await wrapper.vm.$nextTick();
  expect(wrapper.findComponent({ name: "SessionInfoPanel" }).exists()).toBe(false);
  expect(wrapper.findComponent({ name: "FilePanel" }).exists()).toBe(true);
  wrapper.unmount();
});

it("renders workspace management as right-side content with its independent target", () => {
  const panel = useRightPanelStore(); panel.openWorkspace("workspace-A");
  const wrapper = shallowMount(RightPanel);
  expect(wrapper.get('[role="tabpanel"]').attributes("id")).toBe("panel-content-workspace");
  expect(wrapper.getComponent({ name: "WorkspaceManagementPanel" }).props("workspaceId")).toBe("workspace-A");
  expect(wrapper.find('[role="tablist"]').exists()).toBe(false);
  wrapper.unmount();
});

it("switching to another session workspace keeps management open and shows that workspace", async () => {
  const chat = useChatStore();
  chat.sessionWorkspaceId = "workspace-A";
  const panel = useRightPanelStore();
  panel.bindWorkspaceScope("workspace-A");
  panel.openWorkspace("workspace-A");
  const wrapper = shallowMount(RightPanel);
  const management = () => wrapper.getComponent({ name: "WorkspaceManagementPanel" });

  expect(management().props("workspaceId")).toBe("workspace-A");
  chat.sessionId = "session-B";
  chat.sessionWorkspaceId = "workspace-B";
  panel.bindWorkspaceScope("workspace-B");
  await wrapper.vm.$nextTick();

  expect(panel.workspaceTargetId).toBe("workspace-B");
  expect(management().props("workspaceId")).toBe("workspace-B");
  wrapper.unmount();
});

it("switching sessions in the same workspace keeps the management panel on A", async () => {
  const chat = useChatStore();
  chat.sessionWorkspaceId = "workspace-A";
  const panel = useRightPanelStore();
  panel.openWorkspace("workspace-A");
  const wrapper = shallowMount(RightPanel);

  chat.sessionId = "session-B";
  await wrapper.vm.$nextTick();

  expect(wrapper.getComponent({ name: "WorkspaceManagementPanel" }).props("workspaceId")).toBe("workspace-A");
  wrapper.unmount();
});
