import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, ref } from "vue";
import { expect, it, vi } from "vitest";
import type { SessionRepositoryChange } from "@zen/shared";
import SessionChangesSection from "./SessionChangesSection.vue";
import { useChatStore } from "@/stores/chat";

let state: {
  rows: ReturnType<typeof ref<SessionRepositoryChange[]>>;
  error: ReturnType<typeof ref<string>>; feedback: ReturnType<typeof ref<string>>;
  loading: ReturnType<typeof ref<boolean>>; busy: ReturnType<typeof ref<boolean>>;
  refresh: ReturnType<typeof vi.fn>; act: ReturnType<typeof vi.fn>;
};
vi.mock("@/composables/useSessionChanges", () => ({ useSessionChanges: () => state }));
const row = (name: string): SessionRepositoryChange => ({ name, repositoryId: name, repositoryPath: `/workspace/${name}`, executionPath: `/workspace/${name}`, branch: "main", head: "abc", files: ["own.txt"], additions: 2, deletions: 1, binaryFiles: 0 });
const Slot = { template: "<div><slot /></div>" };
const stubs = {
  SessionSectionHead: { props: ["title"], template: "<button>{{ title }}</button>" },
  DropdownMenu: Slot, DropdownMenuTrigger: Slot, DropdownMenuContent: Slot,
  DropdownMenuItem: defineComponent({ emits: ["select"], template: '<button @click="$emit(\'select\')"><slot /></button>' }),
  Dialog: { props: ["open"], template: '<div v-if="open"><slot /></div>' },
  DialogContent: Slot, DialogTitle: { template: '<h2><slot /></h2>' }, DialogDescription: Slot,
};

it("does not close a new chat's action dialog when an old chat's commit finishes late", async () => {
  let finish!: (value: boolean) => void;
  state = { rows: ref([row("A")]), error: ref(""), feedback: ref(""), loading: ref(false), busy: ref(false), refresh: vi.fn(), act: vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; })) };
  const chat = useChatStore(); chat.sessionId = "A"; chat.sessionWorkspaceId = "workspace";
  const wrapper = mount(SessionChangesSection, { global: { stubs } });
  const button = (text: string) => wrapper.findAll("button").find(item => item.text() === text)!;
  await button("提交").trigger("click");
  expect(wrapper.get("h2").text()).toBe("提交当前会话改动");
  await button("确认").trigger("click");
  chat.sessionId = "B"; state.rows.value = [row("B")]; await flushPromises();
  await button("推送").trigger("click");
  expect(wrapper.get("h2").text()).toBe("推送当前分支");
  finish(true); await flushPromises();
  expect(wrapper.get("h2").text()).toBe("推送当前分支");
  expect(wrapper.text()).toContain("B · main");
  wrapper.unmount();
});
