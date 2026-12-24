import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import GitQuickCommit from "./GitQuickCommit.vue";
import GitWorktreeStrip from "./GitWorktreeStrip.vue";
import GitPanel from "./GitPanel.vue";
import { useGitStore } from "@/stores/git";

it("仓库、变更和图谱切换时保持搜索，分支卡变更入口可用，同步失败不显示成功", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const git = useGitStore();
  git.selectedRepositoryPath = "/work/a";
  git.status = { branch: "main", files: [{ path: "a.ts", x: " ", y: "M", add: 1, del: 0, untracked: false }] };
  vi.spyOn(git, "cwd").mockReturnValue("/work/a");
  const trees = vi.spyOn(git, "refreshTrees").mockResolvedValue();
  const summaries = vi.spyOn(git, "refreshSummaries").mockResolvedValue();
  vi.spyOn(git, "startStatusWatch").mockImplementation(() => {});
  const pull = vi.spyOn(git, "pull").mockResolvedValue({ ok: false, error: "conflict" });
  const wrapper = mount(GitPanel, {
    global: { plugins: [pinia], stubs: { GitWorktreeStrip: true, GitChangesSection: true, GitQuickCommit: true } },
  });
  await flushPromises();
  expect(trees).toHaveBeenCalledOnce();
  expect(summaries).toHaveBeenCalledWith(false);
  expect(wrapper.attributes("data-view")).toBe("changes");
  const [repos, , graph] = wrapper.findAll(".git-views button");
  await repos!.trigger("click");
  await wrapper.get(".repo-rail input").setValue("work");
  await graph!.trigger("click");
  expect(wrapper.attributes("data-view")).toBe("graph");
  await wrapper.get(".changes-trigger-btn").trigger("click");
  expect(wrapper.attributes("data-view")).toBe("changes");
  await wrapper.findAll(".git-actions button")[1]!.trigger("click");
  await flushPromises();
  expect(pull).toHaveBeenCalledOnce();
  expect(wrapper.text()).not.toContain("Pull 已完成");
  await repos!.trigger("click");
  expect((wrapper.get(".repo-rail input").element as HTMLInputElement).value).toBe("work");
  wrapper.unmount();
});

it("工作树菜单可按分支与路径找到已关闭和未关闭项，选中只触发一次切换", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const git = useGitStore();
  vi.spyOn(git, "cwd").mockReturnValue("/work/main");
  const select = vi.spyOn(git, "selectTree").mockResolvedValue();
  git.worktrees = ["main", "feature", "bugfix"].map((branch, index) => ({
    branch, path: "/work/" + branch, head: "abcdef", kind: index ? "linked" : "main",
    detached: false, bare: false, locked: false, current: !index, prunable: false, missing: false, operable: true,
  }));
  await git.closeTree("/work/feature");
  const wrapper = mount(GitWorktreeStrip, {
    global: { plugins: [pinia], stubs: { PopoverContent: { template: "<div><slot /></div>" } } },
  });
  expect(wrapper.findAll(".wt-cards .wt-card")).toHaveLength(2);
  expect(wrapper.findAll(".tree-choice")).toHaveLength(3);
  const input = wrapper.get("input");
  await input.setValue("work/FEAT");
  expect(wrapper.findAll(".tree-choice")).toHaveLength(1);
  expect(wrapper.get(".tree-choice").text()).toContain("已关闭");
  await wrapper.get(".tree-choice").trigger("click");
  expect(select).toHaveBeenCalledExactlyOnceWith("/work/feature");
  wrapper.unmount();
});

it("提交始终针对所有已暂存项，存在冲突时不可提交", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const git = useGitStore();
  vi.spyOn(git, "cwd").mockReturnValue("/work/main");
  const file = { path: "a.ts", x: "M", y: "M", add: 1, del: 0, untracked: false };
  git.status = { branch: "main", files: [file, { ...file, path: "b.ts", x: " " }] };
  vi.spyOn(git, "draft", "get").mockReturnValue("update");
  const submit = vi.spyOn(git, "commitStaged").mockResolvedValue({ ok: true });
  const wrapper = mount(GitQuickCommit, { global: { plugins: [pinia] } });
  expect(wrapper.get(".commit-hint").text()).toContain("全部已暂存 · 1");
  await wrapper.get(".commit-submit-btn").trigger("click");
  expect(submit).toHaveBeenCalledExactlyOnceWith("update");
  git.status = { branch: "main", files: [file, { ...file, path: "b.ts", x: "U", y: "U" }] };
  await wrapper.vm.$nextTick();
  expect(wrapper.get(".commit-hint").text()).toContain("合并冲突 · 1");
  expect(wrapper.get(".commit-submit-btn").attributes("disabled")).toBeDefined();
  wrapper.unmount();
});
