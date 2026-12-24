import { mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";

import WorkbenchPages from "./WorkbenchPages.vue";
import { useWorkbenchPageStore } from "@/stores/workbench-page";

afterEach(() => {
  vi.doUnmock("@/components/fleet/FleetPage.vue");
  vi.doUnmock("@/components/sidebar/SkillsDialog.vue");
});

it("首次加载按需请求，快速切换后迟到的页面不会覆盖当前页，返回无需二次加载", async () => {
  const store = useWorkbenchPageStore();
  let ready!: () => void;
  const wait = new Promise<void>(resolve => { ready = resolve; });
  const loadFleet = vi.fn(async () => {
    await wait;
    return { __esModule: true, default: { template: "<p>Fleet</p>" } };
  });
  const loadSkills = vi.fn(() => ({ __esModule: true, default: { template: "<p>Skills</p>" } }));
  vi.doMock("@/components/fleet/FleetPage.vue", loadFleet);
  vi.doMock("@/components/sidebar/SkillsDialog.vue", loadSkills);
  store.open("fleet");
  const view = mount(WorkbenchPages);
  expect(view.find('[role="status"]').exists()).toBe(false);
  await vi.waitFor(() => expect(view.text()).toContain("加载中"));
  expect(loadSkills).not.toHaveBeenCalled();
  store.open("skills");
  await vi.waitFor(() => expect(view.text()).toBe("Skills"));
  ready();
  await vi.dynamicImportSettled();
  expect(view.text()).toBe("Skills");
  store.open("fleet");
  await vi.waitFor(() => expect(view.text()).toBe("Fleet"));
  store.open("skills");
  await view.vm.$nextTick();
  expect(view.text()).toBe("Skills");
  expect(loadFleet).toHaveBeenCalledOnce();
  expect(loadSkills).toHaveBeenCalledOnce();
  view.unmount();
});

it("加载失败留在原分类，可就地重试", async () => {
  const store = useWorkbenchPageStore();
  store.open("skills");
  vi.doMock("@/components/sidebar/SkillsDialog.vue", () => { throw new Error("load failed"); });
  const view = mount(WorkbenchPages, { global: { config: { errorHandler: vi.fn() } } });
  await vi.waitFor(() => expect(view.text()).toContain("页面加载失败"));
  vi.doMock("@/components/sidebar/SkillsDialog.vue", () => ({ __esModule: true, default: { template: "<p>Skills</p>" } }));
  await view.get("button").trigger("click");
  await vi.waitFor(() => expect(view.text()).toBe("Skills"));
  expect(store.page).toBe("skills");
  view.unmount();
});
