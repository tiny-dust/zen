import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/locales";
import { useChatStore } from "@/stores/chat";
import { chatDefaultFramework, defaultFramework } from "@/stores/framework-default";
import FrameworkPicker from "./FrameworkPicker.vue";

let menu: ReturnType<typeof mount<typeof FrameworkPicker>>;
beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
  vi.stubGlobal("vela", { agent: {
    superConnection: vi.fn().mockResolvedValue({ available: false }),
    cliRuntimes: vi.fn().mockResolvedValue([{ id: "codex", label: "Codex", path: "codex" }]),
  } });
  menu = mount(FrameworkPicker, { attachTo: document.body, props: { compact: true } });
});
afterEach(() => {
  menu.unmount();
  i18n.global.locale.value = "zh-CN";
  vi.unstubAllGlobals();
});

async function show() {
  await menu.get("button").trigger("keydown", { key: "Enter" });
  await flushPromises();
}
function choice(id: string) {
  const item = document.querySelector<HTMLElement>('[data-framework="' + id + '"]');
  if (!item) throw new Error(id);
  return item;
}
function menuAction(text: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent?.includes(text));
  if (!item) throw new Error(text);
  return item;
}

it("Auto 在首位，解除 CLI 后可设为会话默认，切回 Vela 恢复手动团队选择", async () => {
  const chat = useChatStore();
  chat.setCollaborationEnabled(true);
  await chat.setSessionRuntimeCli("codex");
  await show();
  expect(document.querySelector("[data-framework]")).toBe(choice("auto"));
  expect(choice("auto").textContent).toContain("当前供应商");
  expect(choice("auto").textContent).toContain("增加用量");
  choice("auto").click();
  await flushPromises();
  expect(chat.sessionRuntimeCli).toBeNull();
  expect(chat.autoAgent).toBe(true);
  expect(menu.get("button").text()).toBe("Auto");
  expect(menu.get("button").attributes("aria-label")).toContain("Auto");

  await show();
  expect(choice("auto").getAttribute("aria-checked")).toBe("true");
  expect(choice("vela").getAttribute("aria-checked")).toBe("false");
  expect(document.querySelector('[role="menuitemcheckbox"]')).toBeNull();
  menuAction("设为此项目").click();
  await flushPromises();
  expect(chatDefaultFramework(chat.sessionWorkspaceId)).toBe("auto");
  expect(chatDefaultFramework("other")).toBe("vela");
  expect(defaultFramework(chat.sessionWorkspaceId)).toBe("vela");

  await show();
  menuAction("取消此项目默认值").click();
  await flushPromises();
  expect(chatDefaultFramework(chat.sessionWorkspaceId)).toBe("vela");
  expect(chat.autoAgent).toBe(true);
  await show();
  choice("vela").click();
  await flushPromises();
  expect(chat.autoAgent).toBe(false);
  expect(chat.collaborationEnabled).toBe(true);
  expect(window.vela!.agent.superConnection).not.toHaveBeenCalled();
});

it.each(["openai-agents", "deepseek-superagent-local"] as const)("%s 键盘打开后单选，移除外部 CLI，可设为项目默认", async (framework) => {
  const chat = useChatStore();
  await chat.setSessionRuntimeCli("codex");
  await show();
  expect(choice("deepseek-superagent").textContent).toContain("检查远端");
  expect(choice("deepseek-superagent-local").textContent).toContain("本机调度");
  choice(framework).click();
  await flushPromises();
  expect(chat.framework).toBe(framework);
  expect(chat.sessionRuntimeCli).toBeNull();
  expect(menu.get("button").attributes("aria-label")).toContain(framework === "openai-agents" ? "OpenAI Agents SDK" : "DeepSeek Super-agent · 本地");
  expect(defaultFramework(chat.sessionWorkspaceId)).toBe("vela");
  await show();
  expect(choice(framework).getAttribute("aria-checked")).toBe("true");
  menuAction("设为此项目").click();
  await flushPromises();
  expect(defaultFramework(chat.sessionWorkspaceId)).toBe(framework);
  expect(defaultFramework("other")).toBe("vela");
  expect(window.vela!.agent.superConnection).not.toHaveBeenCalled();
});

it("紧凑模式下用文字区分两种位置，展开时显示框架名", async () => {
  const chat = useChatStore();
  await chat.setSessionFramework("deepseek-superagent-local");
  expect(menu.get("button").text()).toBe("本地");
  await menu.setProps({ compact: false });
  expect(menu.get("button").text()).toBe("本地 · Super-agent");
  i18n.global.locale.value = "en-US";
  await flushPromises();
  expect(menu.get("button").text()).toBe("Local · Super-agent");
  await chat.setSessionFramework("deepseek-superagent");
  await menu.setProps({ compact: true });
  expect(menu.get("button").text()).toBe("Remote");
});

it("显式检查后显示服务与仓库，再次点击才切到远端，保留项目默认", async () => {
  vi.mocked(window.vela!.agent.superConnection!).mockResolvedValue({ available: true, repository: "owner/project", service: "test" });
  await show();
  const remote = choice("deepseek-superagent");
  expect(window.vela!.agent.superConnection).not.toHaveBeenCalled();
  remote.click();
  await flushPromises();
  expect(window.vela!.agent.superConnection).toHaveBeenCalledTimes(1);
  expect(useChatStore().framework).toBe("vela");
  expect(remote.textContent).toContain("owner/project");
  remote.click();
  await flushPromises();
  expect(useChatStore().framework).toBe("deepseek-superagent");
  expect(menu.get("button").text()).toBe("远端");
  expect(defaultFramework("common")).toBe("vela");
});

it("服务离线和迟到的可用回执都不能接管本地选择", async () => {
  await show();
  const remote = choice("deepseek-superagent");
  remote.click();
  await flushPromises();
  expect(remote.textContent).toContain("需配置服务与仓库");
  let resolve!: () => void;
  vi.mocked(window.vela!.agent.superConnection!).mockImplementationOnce(() =>
    new Promise(done => { resolve = () => done({ available: true, repository: "owner/not-selected" }); }));
  remote.click();
  await flushPromises();
  expect(remote.hasAttribute("data-disabled")).toBe(true);
  choice("deepseek-superagent-local").click();
  await flushPromises();
  await show();
  resolve();
  await flushPromises();
  expect(choice("deepseek-superagent").textContent).not.toContain("owner/not-selected");
  expect(useChatStore().framework).toBe("deepseek-superagent-local");
});

it("恢复旧远端会话可直接查看工单，不需要再次选择框架", async () => {
  const chat = useChatStore();
  await chat.setSessionFramework("deepseek-superagent");
  const inspect = vi.fn().mockResolvedValue({ ticketId: "old-ticket", state: "completed" });
  Object.assign(window.vela!.agent, { inspectSuperRun: inspect });
  await show();
  menuAction("查询最近工单").click();
  await flushPromises();
  expect(inspect).toHaveBeenCalledWith(chat.sessionId, false);
  expect(document.querySelector('[role="status"]')?.textContent).toContain("old-ticket");
  expect(window.vela!.agent.superConnection).not.toHaveBeenCalled();
});

it("团队设置只在内置模式下可操作", async () => {
  await show();
  document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')!.click();
  await flushPromises();
  expect(useChatStore().collaborationEnabled).toBe(true);
  await useChatStore().setSessionFramework("deep-agents");
  await show();
  expect(document.querySelector('[role="menuitemcheckbox"]')).toBeNull();
});
