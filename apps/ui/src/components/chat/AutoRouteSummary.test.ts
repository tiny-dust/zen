import { mount } from "@vue/test-utils";
import { afterEach, expect, it } from "vitest";
import { i18n } from "@/locales";
import AutoRouteSummary from "./AutoRouteSummary.vue";

const route = {
  framework: "vela", modelId: "flash", providerId: "abc", planModelId: "pro",
  collaborationEnabled: true, reason: "team", rules: ["tools", "reasoning-task"],
};

afterEach(() => { i18n.global.locale.value = "zh-CN"; });

it("区分待发送预览和已发送决策，保留双模型顺序与选择理由", async () => {
  const view = mount(AutoRouteSummary, { props: { route, preview: true } });
  expect(view.text()).toContain("下次使用 · Vela · pro → flash · 团队已开启");
  expect(view.attributes("title")).toContain("适合分工");
  expect(view.attributes("title")).toContain("推理模型");
  i18n.global.locale.value = "en-US";
  await view.setProps({ preview: false });
  expect(view.text()).toContain("Auto · Vela · pro → flash · Team on");
  expect(view.text()).not.toContain("abc");
  view.unmount();
});

it("Plan 选定前不把推测当结果，区分实际选择与本地回退", async () => {
  const view = mount(AutoRouteSummary, { props: { route: { ...route, planner: "pending" } } });
  expect(view.text()).toContain("pro → flash · 由 Plan 选择框架和团队");
  expect(view.text()).not.toContain("团队已开启");
  await view.setProps({ route: { ...route, planner: "plan", framework: "deep-agents", collaborationEnabled: false } });
  expect(view.text()).toContain("Plan 决策 · Deep Agents · pro → flash · 团队未开启");
  await view.setProps({ route: { ...route, planner: "fallback" } });
  expect(view.text()).toContain("本地回退");
  view.unmount();
});

it("忽略未知历史记录，区分本地 Super-agent 和团队状态", async () => {
  const view = mount(AutoRouteSummary, { props: { route: { framework: "fake" } } });
  expect(view.find("[data-testid=auto-route]").exists()).toBe(false);
  await view.setProps({ route: { ...route, framework: "deepseek-superagent-local", planModelId: undefined,
    collaborationEnabled: false, reason: "workflow" } });
  expect(view.text()).toContain("本地 · Super-agent · flash · 团队未开启");
  view.unmount();
});
