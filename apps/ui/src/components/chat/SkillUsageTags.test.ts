import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SkillUsageTags from "@/components/chat/SkillUsageTags.vue";
import { useSkillUsageStore } from "@/stores/skill-usage";

import type { SkillFileInfo, SkillSummary } from "@vela/shared";

const skillFiles = vi.hoisted(() => vi.fn());

vi.mock("@/stores/chat", () => ({
  useChatStore: () => ({ sessionId: "s1" }),
}));

vi.mock("@/stores/agent", () => ({
  useAgentStore: () => ({
    skills: [
      { id: "/skills/ponytail", name: "ponytail", dir: "/skills/ponytail" },
    ] as SkillSummary[],
    skillFiles,
  }),
}));

async function mountWithFiles(files: SkillFileInfo[]) {
  skillFiles.mockResolvedValueOnce(files);
  useSkillUsageStore().noteSkills("s1", ["ponytail"]);
  const wrapper = mount(SkillUsageTags);
  await flushPromises();
  return wrapper;
}

describe("SkillUsageTags 技能 tag", () => {
  beforeEach(() => {
    skillFiles.mockReset();
  });

  it("tag 出现时不预拉技能文件（点击弹层才拉）", async () => {
    const wrapper = await mountWithFiles([
      { path: "SKILL.md", size: 10 },
      { path: "stats/dashboard.json", size: 20 },
    ]);
    expect(wrapper.text()).toContain("ponytail");
    expect(skillFiles).not.toHaveBeenCalled();
  });

  it("技能带看板/数据文件也不再给 tag 加独特样式", async () => {
    const wrapper = await mountWithFiles([
      { path: "SKILL.md", size: 10 },
      { path: "stats/dashboard.json", size: 20 },
    ]);
    expect(wrapper.find("button.skill-tag-extra").exists()).toBe(false);
  });
  it("技能和 MCP 共用图标、单行标签与调用次数结构", async () => {
    const store = useSkillUsageStore();
    store.noteSkills("s1", ["ponytail"]);
    store.noteToolStart("s1", "mcp__filesystem__read", {});
    store.noteToolEnd("s1", "mcp__filesystem__read", true, {});
    store.noteToolStart("s1", "mcp__filesystem__read", {});
    const wrapper = mount(SkillUsageTags);
    const tags = wrapper.findAll(".zen-tag");
    expect(tags).toHaveLength(2);
    expect(tags.every(tag => tag.findAll(".zen-tag__icon").length === 1)).toBe(true);
    expect(tags.every(tag => tag.findAll(".zen-tag__label").length === 1)).toBe(true);
    const mcp = tags.find(tag => tag.get(".zen-tag__label").text() === "filesystem");
    expect(mcp?.get(".zen-tag__meta").text()).toBe("×2");
    expect(mcp?.find("svg.animate-spin").exists()).toBe(true);
    wrapper.unmount();
  });

});
