import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import EnvInfoSection from "./EnvInfoSection.vue";
import { useLayoutStore } from "@/stores/layout";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";
import { useWorkbenchPageStore } from "@/stores/workbench-page";

const render = () => mount(EnvInfoSection, { global: { stubs: { ExportSessionDialog: true } } });
describe("environment workspace management entry", () => {
  it("removes work status while keeping management and export actions", async () => {
    const chat = useChatStore(); chat.sessionId = "status-session";
    const wrapper = render();
    expect(wrapper.text()).not.toContain("工作状态");
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("工作区管理");
    expect(wrapper.text()).toContain("导出会话");
    chat.status = "tool-running";
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    wrapper.unmount();
  });
  it("does not duplicate transcript errors in the environment actions", async () => {
    const chat = useChatStore(); chat.sessionId = "failed-session";
    chat.status = "error"; chat.lastError = "MCP unavailable";
    const wrapper = render();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    chat.sessionId = "fresh-session"; chat.status = "idle"; chat.lastError = "";
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });
  it("opens management beside the conversation and uses its current workspace", async () => {
    const chat = useChatStore(); chat.sessionId = "A"; chat.sessionWorkspaceId = "workspace-A";
    useLayoutStore().infoOpen = true;
    const wrapper = render();
    await wrapper.get('[data-testid="environment-workspace-management"]').trigger("click");
    expect(useRightPanelStore().activeTab?.kind).toBe("workspace");
    expect(useRightPanelStore().workspaceTargetId).toBe("workspace-A");
    expect(useWorkbenchPageStore().page).toBe("chat");
    expect(useLayoutStore().infoOpen).toBe(false);
    wrapper.unmount();
  });
  it("keeps the entry usable for a session without a workspace so it can show a clear empty state", async () => {
    const chat = useChatStore(); chat.sessionId = "common-session"; chat.sessionWorkspaceId = "common";
    const wrapper = render();
    await wrapper.get('[data-testid="environment-workspace-management"]').trigger("click");
    expect(useRightPanelStore().activeTab?.kind).toBe("workspace");
    expect(useRightPanelStore().workspaceTargetId).toBe("common");
    wrapper.unmount();
  });
});
