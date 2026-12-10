import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";

import PermissionPicker from "@/components/chat/PermissionPicker.vue";
import { useAgentStore } from "@/stores/agent";

const wrappers: ReturnType<typeof mount<typeof PermissionPicker>>[] = [];
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function picker(compact = false) {
  setActivePinia(createPinia());
  const wrapper = mount(PermissionPicker, { attachTo: document.body, props: { compact } });
  wrappers.push(wrapper);
  return wrapper;
}

function choice(label: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    .find(node => node.textContent?.includes(label));
  if (!item) throw new Error(`Missing permission choice: ${label}`);
  return item;
}

it("底部显示实际全局权限，命令与下拉复用同一选择器，保存后更新", async () => {
  const wrapper = picker();
  const store = useAgentStore();
  store.settings.permissionMode = "full";
  const update = vi.spyOn(store, "updateSettings").mockImplementation(async partial => {
    store.settings = { ...store.settings, ...partial };
  });
  await flushPromises();
  expect(wrapper.get("button").text()).toContain("完全访问权限");
  wrapper.vm.openPanel();
  await flushPromises();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.textContent).toContain("全局权限 · 对所有会话生效");
  expect(document.body.textContent).toContain("API 会话立即更新权限");
  expect(choice("完全访问权限").getAttribute("aria-checked")).toBe("true");
  choice("智能权限").click();
  await flushPromises();
  expect(update).toHaveBeenCalledExactlyOnceWith({ permissionMode: "smart" });
  expect(wrapper.get("button").attributes("aria-label")).toContain("智能权限");
  expect(document.querySelector('[role="menu"][data-state="open"]')).toBeNull();
});

it("权限保存失败不假切换，可保留菜单重试", async () => {
  const wrapper = picker();
  const store = useAgentStore();
  const originalMode = store.permissionMode;
  const update = vi.spyOn(store, "updateSettings").mockRejectedValueOnce(new Error("保存权限失败"));
  wrapper.vm.openPanel();
  await flushPromises();
  choice("完全访问权限").click();
  await flushPromises();
  expect(store.permissionMode).toBe(originalMode);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("保存权限失败");
  expect(document.querySelector('[role="menu"][data-state="open"]')).not.toBeNull();
  update.mockImplementation(async partial => { store.settings = { ...store.settings, ...partial }; });
  choice("完全访问权限").click();
  await flushPromises();
  expect(store.permissionMode).toBe("full");
  expect(document.querySelector('[role="menu"][data-state="open"]')).toBeNull();
});

it("等待保存时保持旧值且阻止重复切换", async () => {
  const wrapper = picker();
  const store = useAgentStore();
  const originalMode = store.permissionMode;
  let finish = () => {};
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const update = vi.spyOn(store, "updateSettings").mockImplementation(async partial => {
    await pending;
    store.settings = { ...store.settings, ...partial };
  });
  wrapper.vm.openPanel();
  await flushPromises();
  choice("完全访问权限").click();
  await flushPromises();
  expect(store.permissionMode).toBe(originalMode);
  expect(wrapper.get("button").attributes("disabled")).toBeDefined();
  expect(choice("智能权限").getAttribute("aria-disabled")).toBe("true");
  choice("智能权限").click();
  await flushPromises();
  expect(update).toHaveBeenCalledTimes(1);
  finish();
  await flushPromises();
  expect(store.permissionMode).toBe("full");
});

it("窄栏保留可访问当前权限，并实时反映设置页改动", async () => {
  const wrapper = picker(true);
  const store = useAgentStore();
  store.settings.permissionMode = "smart";
  await flushPromises();
  expect(wrapper.get("button").text()).toBe("");
  expect(wrapper.get("button").attributes("aria-label")).toContain("智能权限");
  store.settings.permissionMode = "full";
  await flushPromises();
  expect(wrapper.get("button").attributes("title")).toContain("完全访问权限");
  await wrapper.get("button").trigger("keydown", { key: "Enter" });
  await flushPromises();
  expect(choice("完全访问权限").getAttribute("aria-checked")).toBe("true");
});
