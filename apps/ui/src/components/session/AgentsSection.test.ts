import { mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import AgentsSection from "@/components/session/AgentsSection.vue";
import { emptyTeamDraft, validateTeamDraft } from "@/components/session/team-draft";
import { useAgentsStore } from "@/stores/agents";

let pinia: ReturnType<typeof createPinia>;
beforeEach(() => { pinia = createPinia(); setActivePinia(pinia); });
afterEach(() => disposePinia(pinia));

describe("AgentsSection", () => {
  it("无当前会话子 Agent 时隐藏，也不再加载全局团队或手工讨论入口", () => {
    const wrapper = mount(AgentsSection);
    expect(wrapper.find("section").exists()).toBe(false);
    expect(wrapper.find('[data-testid="team-create"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="discussion-create"]').exists()).toBe(false);
    wrapper.unmount();
  });
  it("切换会话不会展示另一个会话的子 Agent", async () => {
    const agents = useAgentsStore();
    agents.ensureSession("a");
    const wrapper = mount(AgentsSection);
    expect(wrapper.find("section").exists()).toBe(false);
    agents.ensureSession("b");
    await wrapper.vm.$nextTick();
    expect(wrapper.find("section").exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("团队草稿校验", () => {
  it("成员重复优先于人数不足提示", () => {
    const draft = { ...emptyTeamDraft(), name: "小组", memberIds: ["e1", "e1"] };
    expect(validateTeamDraft(draft)).toBe("membersDuplicate");
  });

  it("成员数与名称按顺序校验", () => {
    expect(validateTeamDraft(emptyTeamDraft())).toBe("name");
    expect(validateTeamDraft({ ...emptyTeamDraft(), name: "小组", memberIds: ["e1"] })).toBe(
      "membersTooFew",
    );
    expect(
      validateTeamDraft({
        ...emptyTeamDraft(),
        name: "小组",
        memberIds: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"],
      }),
    ).toBe("membersTooMany");
    expect(validateTeamDraft({ ...emptyTeamDraft(), name: "小组", memberIds: ["e1", "e2"] })).toBe("");
  });
});
