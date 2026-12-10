import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it } from "vitest";

import TeamCollaborationToggle from "@/components/chat/TeamCollaborationToggle.vue";
import { useChatStore } from "@/stores/chat";

let pinia: ReturnType<typeof createPinia>;
beforeEach(() => { localStorage.clear(); pinia = createPinia(); setActivePinia(pinia); });
afterEach(() => { disposePinia(pinia); localStorage.clear(); });

it("团队开关按会话隔离，重建 store 后保留显式开启和关闭", async () => {
  const chat = useChatStore();
  chat.sessionId = "a";
  const wrapper = mount(TeamCollaborationToggle);
  expect(wrapper.get('[role="switch"]').attributes("aria-checked")).toBe("false");
  await wrapper.get("button").trigger("click");
  expect(chat.collaborationEnabled).toBe(true);
  chat.sessionId = "b";
  await flushPromises();
  expect(chat.collaborationEnabled).toBe(false);
  chat.setCollaborationEnabled(true);
  chat.setCollaborationEnabled(false);
  wrapper.unmount();
  disposePinia(pinia); pinia = createPinia(); setActivePinia(pinia);
  const restored = useChatStore();
  restored.sessionId = "a"; expect(restored.collaborationEnabled).toBe(true);
  restored.sessionId = "b"; expect(restored.collaborationEnabled).toBe(false);
});

it("旧专家会话迁移开启，用户关闭后不会被旧值重新开启", async () => {
  localStorage.setItem("zen.expertMode", JSON.stringify({ legacy: true }));
  const chat = useChatStore(); chat.sessionId = "legacy";
  expect(chat.collaborationEnabled).toBe(true);
  chat.setCollaborationEnabled(false);
  expect(chat.collaborationEnabled).toBe(false);
  chat.status = "tool-running";
  const wrapper = mount(TeamCollaborationToggle, { props: { compact: true } });
  await flushPromises();
  expect(wrapper.get("button").attributes("title")).toContain("下一轮生效");
  expect(wrapper.get('[role="switch"]').attributes("aria-label")).toBe("团队讨论");
  wrapper.unmount();
});
