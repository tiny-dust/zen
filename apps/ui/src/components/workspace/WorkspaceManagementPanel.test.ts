import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import WorkspaceManagementPanel from "./WorkspaceManagementPanel.vue";

const render = (workspaceId: string) => mount(WorkspaceManagementPanel, {
  props: { workspaceId }, global: { stubs: { WorkspaceManagementPage: true } },
});
describe("workspace right-panel scope", () => {
  it("shows a clear empty state for common and unbound sessions without mounting the overview", async () => {
    const wrapper = render("common");
    expect(wrapper.get('[data-testid="workspace-management-empty"]').text()).toContain("未绑定工作区");
    expect(wrapper.text()).not.toContain("当前会话改动");
    expect(wrapper.findComponent({ name: "WorkspaceManagementPage" }).exists()).toBe(false);
    await wrapper.setProps({ workspaceId: "" });
    expect(wrapper.find('[data-testid="workspace-management-empty"]').exists()).toBe(true);
    wrapper.unmount();
  });
  it("embeds the shared management view and follows workspace changes", async () => {
    const wrapper = render("workspace-A");
    const page = wrapper.getComponent({ name: "WorkspaceManagementPage" });
    expect(page.props()).toMatchObject({ workspaceId: "workspace-A", embedded: true });
    await wrapper.setProps({ workspaceId: "workspace-B" });
    expect(page.props("workspaceId")).toBe("workspace-B");
    wrapper.unmount();
  });
});
