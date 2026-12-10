import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";

import InfoPopup from "./InfoPopup.vue";
import { useChatStore } from "@/stores/chat";
import { useLayoutStore } from "@/stores/layout";

let wrapper: ReturnType<typeof mount<typeof InfoPopup>> | undefined;
afterEach(() => {
  wrapper?.unmount(); wrapper = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("lets the titlebar button close the card and preserves focus when clicking outside", async () => {
  const layout = useLayoutStore();
  const anchor = document.createElement("button");
  anchor.setAttribute("data-session-info-trigger", "");
  anchor.onclick = () => layout.toggleInfo();
  const outside = document.createElement("input");
  document.body.append(anchor, outside);
  wrapper = mount(InfoPopup, { attachTo: document.body, global: { stubs: { SessionInfoPanel: { template: '<button>Inside</button>' } } } });
  anchor.click(); await flushPromises();
  expect(layout.infoOpen).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 10));
  anchor.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }));
  anchor.click(); await flushPromises();
  expect(layout.infoOpen).toBe(false);
  anchor.click(); await flushPromises();
  await new Promise(resolve => setTimeout(resolve, 10));
  outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }));
  outside.focus(); await flushPromises();
  expect(layout.infoOpen).toBe(false);
  expect(document.activeElement).toBe(outside);
});

it("keeps the repository confirmation alive inside the anchored environment card", async () => {
  const sessionAction = vi.fn(async () => ({ ok: true, message: "fix: scoped change" }));
  vi.stubGlobal("zen", {
    workspaceManagement: {
      sessionChanges: async () => [{ repositoryId: "console", repositoryPath: "/workspace/console", executionPath: "/workspace/console", name: "console", branch: "feature/card", head: "abc", files: ["a.ts"], additions: 12, deletions: 3, binaryFiles: 0 }],
      sessionAction,
    },
  });
  const chat = useChatStore(); chat.sessionId = "chat-A"; chat.sessionWorkspaceId = "workspace";
  const anchor = document.createElement("button");
  anchor.setAttribute("data-session-info-trigger", ""); document.body.append(anchor);
  wrapper = mount(InfoPopup, { attachTo: document.body, global: { stubs: { ExportSessionDialog: true } } });
  useLayoutStore().infoOpen = true;
  await flushPromises();
  const row = document.querySelector<HTMLElement>('[data-repository="/workspace/console"]');
  expect(row).not.toBeNull();
  row?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  await flushPromises();
  const commit = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button')].find(item => item.textContent?.trim() === "提交");
  expect(commit).toBeDefined();
  commit?.click();
  await flushPromises();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"][data-slot="dialog-content"]');
  expect(dialog?.textContent).toContain("提交当前会话改动");
  expect(sessionAction).not.toHaveBeenCalled();
  const confirm = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(item => item.textContent?.trim() === "确认");
  expect(confirm).toBeDefined();
  confirm?.click();
  await flushPromises();
  expect(sessionAction).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "chat-A", repositoryPath: "/workspace/console", expectedBranch: "feature/card", action: "commit" }));
  expect(document.body.textContent).toContain("已提交：fix: scoped change");
});

it.each(["cancel", "escape"])("returns keyboard focus to the repository after %s closes its confirmation", async (close) => {
  vi.stubGlobal("zen", { workspaceManagement: {
    sessionChanges: async () => [{ repositoryId: "console", repositoryPath: "/workspace/console", executionPath: "/workspace/console", name: "console", branch: "main", head: "abc", files: ["a.ts"], additions: 1, deletions: 0, binaryFiles: 0 }],
  } });
  const chat = useChatStore(); chat.sessionId = "chat-A"; chat.sessionWorkspaceId = "workspace";
  const anchor = document.createElement("button"); anchor.setAttribute("data-session-info-trigger", ""); document.body.append(anchor);
  wrapper = mount(InfoPopup, { attachTo: document.body, global: { stubs: { ExportSessionDialog: true } } });
  useLayoutStore().infoOpen = true;
  await flushPromises();
  const row = document.querySelector<HTMLButtonElement>('[data-repository="/workspace/console"]');
  row?.focus(); row?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  await flushPromises();
  const commit = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button')].find(item => item.textContent?.trim() === "提交");
  commit?.click(); await flushPromises();
  const dialog = document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
  expect(dialog).not.toBeNull();
  if (close === "escape") document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  else [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(button => button.textContent?.trim() === "取消")?.click();
  await flushPromises(); await new Promise(resolve => setTimeout(resolve, 20));
  expect(useLayoutStore().infoOpen).toBe(true);
  expect(document.activeElement).toBe(row);
});
