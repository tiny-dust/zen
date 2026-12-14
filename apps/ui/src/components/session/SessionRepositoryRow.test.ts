import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it } from "vitest";
import type { SessionRepositoryChange } from "@vela/shared";
import SessionRepositoryRow from "./SessionRepositoryRow.vue";

const row: SessionRepositoryChange = { name: "console", repositoryId: "console", repositoryPath: "/workspace/console", executionPath: "/copies/console", branch: "feature", head: "abc", files: ["a.ts"], additions: 2, deletions: 1, binaryFiles: 0 };
afterEach(() => { document.body.innerHTML = ""; });

it("keeps hover actions reachable without navigating or stealing the editor focus", async () => {
  const editor = document.createElement("textarea"); document.body.append(editor); editor.focus();
  const wrapper = mount(SessionRepositoryRow, { props: { row }, attachTo: document.body });
  const trigger = wrapper.get("button[data-repository]");
  await trigger.trigger("pointerenter"); await flushPromises();
  expect(document.activeElement).toBe(editor);
  expect(wrapper.emitted("open")).toBeUndefined();
  const popup = document.querySelector<HTMLElement>('[data-slot="popover-content"]');
  expect(popup).not.toBeNull();
  await trigger.trigger("pointerleave");
  popup?.dispatchEvent(new Event("pointerenter"));
  await new Promise(resolve => setTimeout(resolve, 210));
  const commit = Array.from(document.querySelectorAll("button")).find(button => button.textContent?.trim() === "提交");
  expect(commit).toBeTruthy(); commit?.click(); await flushPromises();
  expect(wrapper.emitted("action")).toEqual([["commit"]]);
  expect(wrapper.emitted("open")).toBeUndefined();
  wrapper.unmount();
});

it("opens actions with ArrowDown and returns focus on Escape", async () => {
  const wrapper = mount(SessionRepositoryRow, { props: { row }, attachTo: document.body });
  const trigger = wrapper.get<HTMLButtonElement>("button[data-repository]");
  trigger.element.focus();
  await trigger.trigger("keydown", { key: "ArrowDown" }); await flushPromises();
  expect(document.activeElement?.textContent?.trim()).toBe("提交");
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await flushPromises();
  expect(trigger.attributes("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger.element);
  wrapper.unmount();
});

it("does not pull keyboard focus back after interacting outside the action popup", async () => {
  const editor = document.createElement("textarea"); document.body.append(editor);
  const wrapper = mount(SessionRepositoryRow, { props: { row }, attachTo: document.body });
  await wrapper.get("button[data-repository]").trigger("keydown", { key: "ArrowDown" }); await flushPromises();
  editor.focus(); await flushPromises();
  expect(document.activeElement).toBe(editor);
  expect(wrapper.get("button[data-repository]").attributes("aria-expanded")).toBe("false");
  wrapper.unmount();
});
