import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IconFolder } from "@tabler/icons-vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { useChatStore } from "@/stores/chat";
import ChatStarters from "@/components/chat/ChatStarters.vue";
import ConversationWelcome from "@/components/chat/ConversationWelcome.vue";
import WorkspaceLauncher from "@/components/right/WorkspaceLauncher.vue";
import ResourceNotice from "./ResourceNotice.vue";

beforeEach(() => { setActivePinia(createPinia()); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("presents an identifiable start and offers editable prompts without sending", async () => {
  const welcome = mount(ConversationWelcome);
  expect(welcome.get("h1").text()).not.toBe("");
  const starters = mount(ChatStarters);
  const actions = starters.findAll("button");
  expect(actions).toHaveLength(3);
  for (const button of actions) await button.trigger("click");
  expect(starters.emitted("choose")).toEqual(actions.map(button => [button.attributes("title")]));
  expect(useChatStore().messages).toHaveLength(0);
});

it("announces the empty state and omits unsupported desktop commands", () => {
  const view = mount(ResourceNotice, { props: { icon: IconFolder, title: "Empty", description: "Open a folder" } });
  expect(view.get('[role=status]').text()).toContain("Empty");
  vi.stubGlobal("vela", undefined);
  expect(mount(WorkspaceLauncher).find("button").exists()).toBe(false);
});

it("only opens a new task after successful folder selection and preserves cancellation", async () => {
  vi.stubGlobal("vela", { workspace: { create: vi.fn() } });
  const store = useWorkspaceStore();
  const create = vi.spyOn(store, "create").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const newTask = vi.spyOn(useChatStore(), "newTask").mockResolvedValue(undefined);
  const view = mount(WorkspaceLauncher);
  await view.get("button").trigger("click");
  await flushPromises();
  expect(newTask).not.toHaveBeenCalled();
  await view.get("button").trigger("click");
  await flushPromises();
  expect(create).toHaveBeenCalledTimes(2);
  expect(newTask).toHaveBeenCalledExactlyOnceWith(store.activeId);
});
