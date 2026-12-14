import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TeamDiscussionSection from "@/components/session/TeamDiscussionSection.vue";
import { useChatStore } from "@/stores/chat";
import type { SessionTeam } from "@vela/shared";

let pinia: ReturnType<typeof createPinia>;
let wrapper: ReturnType<typeof mount> | undefined;
let update: (team: SessionTeam) => void;
const unsub = vi.fn();
const team: SessionTeam = { id: "ta", sessionId: "a", name: "鉴权评审", members: [{ id: "e1", name: "实现", role: "实现" }, { id: "e2", name: "验证", role: "验证" }], createdAt: 1 };
beforeEach(() => {
  localStorage.clear(); pinia = createPinia(); setActivePinia(pinia); useChatStore().sessionId = "a";
  vi.stubGlobal("vela", { discussions: { listTeams: vi.fn(async () => []), onTeamUpdated: vi.fn((cb) => { update = cb; return unsub; }) } });
});
afterEach(() => { wrapper?.unmount(); wrapper = undefined; disposePinia(pinia); vi.unstubAllGlobals(); localStorage.clear(); });
const options = { attachTo: document.body, global: { stubs: { DiscussionSection: { template: '<div data-testid="discussion-stub" />' } } } };

it("无记录且关闭时隐藏；创建团队后可见，关闭开关也不丢记录", async () => {
  wrapper = mount(TeamDiscussionSection, options);
  await flushPromises();
  expect(wrapper.get('[data-testid="team-discussion-section"]').isVisible()).toBe(false);
  update({ ...team, sessionId: "other" });
  await flushPromises(); expect(wrapper.find('[data-testid="session-team"]').exists()).toBe(false);
  update(team);
  await flushPromises();
  expect(wrapper.text()).toContain("鉴权评审");
  expect(wrapper.get('[data-testid="team-discussion-section"]').isVisible()).toBe(true);
  useChatStore().setCollaborationEnabled(false);
  await flushPromises(); expect(wrapper.text()).toContain("鉴权评审");
  useChatStore().sessionId = "b";
  await flushPromises(); expect(wrapper.find('[data-testid="session-team"]').exists()).toBe(false);
});

it("开启后显示自动组队说明，不提供手工配置全局团队入口", async () => {
  useChatStore().setCollaborationEnabled(true);
  wrapper = mount(TeamDiscussionSection, options);
  await flushPromises();
  expect(wrapper.text()).toContain("自行组建团队");
  expect(wrapper.find('[data-testid="team-create"]').exists()).toBe(false);
  expect(wrapper.find('[data-testid="discussion-create"]').exists()).toBe(false);
});

it("加载期间收到团队事件不会被迟到的旧列表覆盖", async () => {
  let resolve: (teams: SessionTeam[]) => void = () => undefined;
  const bridge = window.vela;
  if (!bridge) throw new Error("测试需要已安装的会话接口桩");
  vi.mocked(bridge.discussions.listTeams).mockImplementation(() => new Promise((done) => { resolve = done; }));
  wrapper = mount(TeamDiscussionSection, options);
  await flushPromises();
  update(team);
  resolve([]);
  await flushPromises();
  expect(wrapper.text()).toContain("鉴权评审");
  expect(wrapper.get('[data-testid="team-discussion-section"]').isVisible()).toBe(true);
});
