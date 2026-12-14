import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it } from "vitest";

import GitBranchCard from "./GitBranchCard.vue";
import { useGitStore } from "@/stores/git";

import type { GitBranchInfo, GitStatus } from "@vela/shared";

function mountCard(status: GitStatus, remote: GitBranchInfo[] = []) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useGitStore();
  store.status = status;
  store.branches = { local: [], remote };
  return mount(GitBranchCard, { global: { plugins: [pinia] } });
}

const REMOTE_MAIN: GitBranchInfo = { name: "origin/main", current: false, remote: "origin" };

describe("GitBranchCard 分支卡", () => {
  it("分支名与改动数取真实字段", () => {
    const wrapper = mountCard({
      branch: "feat/due-reminders",
      files: [{ path: "a.ts", x: " ", y: "M", add: 1, del: 0, untracked: false }],
    });
    expect(wrapper.text()).toContain("feat/due-reminders");
    expect(wrapper.text()).toContain("1 个改动");
  });

  it("无 upstream（ahead/behind 缺失）时不渲染箭头与上游行", () => {
    const wrapper = mountCard(
      {
        branch: "main",
        files: [{ path: "a.ts", x: " ", y: "M", add: 1, del: 0, untracked: false }],
      },
      [REMOTE_MAIN],
    );
    expect(wrapper.text()).not.toContain("↑");
    expect(wrapper.text()).not.toContain("↓");
    // 远端跟踪分支存在但没有 upstream 配置：不能凭名字猜出 origin 行
    expect(wrapper.text()).not.toContain("origin/main");
  });

  it("有 upstream 时展示 ↑a ↓b 与 origin/<branch>", () => {
    const wrapper = mountCard(
      {
        branch: "feat/due-reminders",
        files: [{ path: "a.ts", x: " ", y: "M", add: 1, del: 0, untracked: false }],
        ahead: 2,
        behind: 1,
      },
      [{ name: "origin/feat/due-reminders", current: false, remote: "origin" }],
    );
    expect(wrapper.text()).toContain("↑2");
    expect(wrapper.text()).toContain("↓1");
    expect(wrapper.text()).toContain("origin/feat/due-reminders");
  });

  it("有 upstream 但远端分支列表里找不到同名跟踪分支时不渲染上游行", () => {
    const wrapper = mountCard(
      {
        branch: "feat/due-reminders",
        files: [{ path: "a.ts", x: " ", y: "M", add: 1, del: 0, untracked: false }],
        ahead: 1,
        behind: 0,
      },
      [REMOTE_MAIN],
    );
    expect(wrapper.text()).not.toContain("origin/");
  });

  it("点击改动数切到变更视图；无改动时按钮禁用", async () => {
    const wrapper = mountCard({
      branch: "main",
      files: [{ path: "a.ts", x: " ", y: "M", add: 1, del: 0, untracked: false }],
    });
    await wrapper.get("button").trigger("click");
    expect(wrapper.emitted("showChanges")).toHaveLength(1);

    const empty = mountCard({ branch: "main", files: [] });
    expect(empty.get("button").attributes("disabled")).toBeDefined();
  });
});
