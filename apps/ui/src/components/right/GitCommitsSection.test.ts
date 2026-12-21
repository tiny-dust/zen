import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, vi } from "vitest";

import GitCommitsSection from "./GitCommitsSection.vue";
import { useGitStore } from "@/stores/git";

import type { GitLogEntry } from "@vela/shared";

const DAY = 24 * 60 * 60 * 1000;

const LOG: GitLogEntry[] = [
  {
    hash: "aaa1111aaaa1111",
    parents: ["bbb2222bbbb2222"],
    author: "Alice",
    time: Date.UTC(2026, 11, 1, 10, 30),
    subject: "feat: due reminders",
    refs: ["HEAD -> feat/due-reminders", "origin/feat/due-reminders"],
  },
  {
    hash: "bbb2222bbbb2222",
    parents: [],
    author: "Bob",
    time: Date.UTC(2026, 10, 20, 8, 0) - DAY,
    subject: "chore: init repo",
    refs: ["tag: v1.3.2"],
  },
];

function mountSection(log: GitLogEntry[] = LOG) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useGitStore();
  store.log = log;
  return mount(GitCommitsSection, { global: { plugins: [pinia] } });
}

function searchInput(wrapper: ReturnType<typeof mountSection>) {
  return wrapper.get('input[aria-label="标题、作者或 SHA"]');
}

describe("GitCommitsSection 提交列表", () => {
  it("行内展示摘要、ref 徽标与作者/时间右列", () => {
    const wrapper = mountSection();
    const text = wrapper.text();
    expect(text).toContain("feat: due reminders");
    expect(text).toContain("chore: init repo");
    expect(text).toContain("feat/due-reminders");
    expect(text).toContain("v1.3.2");
    expect(text).toContain("Alice");
    expect(text).toContain("Bob");
  });

  it("搜索只过滤已加载提交：按作者 / 标题 / SHA 命中", async () => {
    const wrapper = mountSection();
    const input = searchInput(wrapper);

    await input.setValue("bob");
    expect(wrapper.text()).toContain("chore: init repo");
    expect(wrapper.text()).not.toContain("feat: due reminders");

    await input.setValue("reminders");
    expect(wrapper.text()).toContain("feat: due reminders");
    expect(wrapper.text()).not.toContain("chore: init repo");

    await input.setValue("bbb2222");
    expect(wrapper.text()).toContain("chore: init repo");
    expect(wrapper.text()).not.toContain("feat: due reminders");
  });

  it("搜索无结果时给空态，不残留上一轮命中行", async () => {
    const wrapper = mountSection();
    await searchInput(wrapper).setValue("zzz-no-such-commit");
    expect(wrapper.text()).toContain("没有匹配的提交");
    expect(wrapper.text()).not.toContain("feat: due reminders");
    expect(wrapper.text()).not.toContain("chore: init repo");
  });

  it("没有提交也没有搜索时展示常规空态", () => {
    const wrapper = mountSection([]);
    expect(wrapper.text()).toContain("目录中没有 Git 仓库");
  });
});

it("提交可展开查看被截断的完整标识，收起后恢复紧凑布局", async () => {
  const wrapper = mountSection();
  const first = wrapper.get("button.commit-row");
  expect(first.attributes("aria-expanded")).toBe("false");
  await first.trigger("click");
  expect(first.attributes("aria-expanded")).toBe("true");
  expect(first.get(".commit-hash").text()).toBe(LOG[0]!.hash);
  await first.trigger("click");
  expect(wrapper.find(".commit-hash").exists()).toBe(false);
});

it("读取记录失败保留错误和重试入口，避免误报仓库为空", async () => {
  const wrapper = mountSection([]);
  useGitStore().logError = "history unavailable";
  await wrapper.vm.$nextTick();
  const alert = wrapper.get('[role="alert"]');
  expect(alert.text()).toContain("history unavailable");
  expect(alert.get("button").text()).toBe("重试");
  expect(wrapper.text()).not.toContain("目录中没有 Git 仓库");
});

it("图谱下拉可搜索本地及远端分支，保留全部和当前，筛选不会检出分支", async () => {
  const wrapper = mountSection();
  const store = useGitStore();
  const checkout = vi.spyOn(store, "checkout");
  store.branches = {
    local: [{ name: "main", current: true }, { name: "all", current: false }],
    remote: [
      { name: "origin/HEAD", current: false },
      { name: "origin/feature/a", current: false },
    ],
  };
  const trigger = wrapper.get(".mini-select");
  const open = async () => {
    await trigger.trigger("click");
    await flushPromises();
    return new DOMWrapper(document.body);
  };
  const choose = async (label: string) => {
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.trim() === label);
    expect(option).toBeTruthy();
    option!.click();
    await flushPromises();
    expect(trigger.attributes("aria-expanded")).toBe("false");
  };
  try {
    const menu = await open();
    expect(menu.text()).toContain("本地分支");
    expect(menu.text()).toContain("远端分支");
    expect(menu.text()).not.toContain("origin/HEAD");
    const filter = menu.get('input[data-slot="command-input"]');
    await filter.setValue("feature");
    expect(menu.findAll('[role="option"]').map(item => item.text())).toEqual(["origin/feature/a"]);
    await filter.trigger("keydown", { key: "ArrowDown" });
    await filter.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.logRef).toBe("refs/remotes/origin/feature/a");
    expect(trigger.text()).toBe("origin/feature/a");
    await open();
    await choose("all");
    expect(store.logRef).toBe("refs/heads/all");
    await open();
    await choose("当前分支");
    expect(store.logRef).toBe("HEAD");
    await open();
    await choose("全部分支");
    expect(store.logRef).toBe("");
    expect(checkout).not.toHaveBeenCalled();
  } finally {
    wrapper.unmount();
  }
});

it("远端未获取时提示 Fetch，加载中和提交搜索无命中时不误提示", async () => {
  const wrapper = mountSection([]);
  const store = useGitStore();
  vi.spyOn(store, "cwd").mockReturnValue("/repo");
  store.logRef = "refs/remotes/origin/topic";
  store.logLoading = true;
  await wrapper.vm.$nextTick();
  expect(wrapper.text()).not.toContain("Fetch");
  store.logLoading = false;
  await wrapper.vm.$nextTick();
  expect(wrapper.text()).toContain("Fetch");
  store.log = LOG;
  await searchInput(wrapper).setValue("not-a-match");
  expect(wrapper.text()).toContain("没有匹配的提交");
  expect(wrapper.text()).not.toContain("Fetch");
  wrapper.unmount();
});
