import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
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
