import { flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionRepositoryChange } from "@vela/shared";
import SessionChangesSection from "./SessionChangesSection.vue";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";
import { useLayoutStore } from "@/stores/layout";

const git = vi.hoisted(() => ({ selectRepository: vi.fn(async () => undefined), mutationBusy: false }));
vi.mock("@/stores/git", () => ({ useGitStore: () => git }));
afterEach(() => { document.body.innerHTML = ""; git.mutationBusy = false; vi.clearAllMocks(); });

let state: {
  rows: ReturnType<typeof ref<SessionRepositoryChange[]>>;
  error: ReturnType<typeof ref<string>>; feedback: ReturnType<typeof ref<string>>;
  loading: ReturnType<typeof ref<boolean>>; busy: ReturnType<typeof ref<boolean>>;
  refresh: ReturnType<typeof vi.fn>; act: ReturnType<typeof vi.fn>;
};
vi.mock("@/composables/useSessionChanges", () => ({ useSessionChanges: () => ({ ...state, notice: ref("") }) }));
const row = (name: string): SessionRepositoryChange => ({ name, repositoryId: name, repositoryPath: `/workspace/${name}`, executionPath: `/workspace/${name}`, branch: "main", head: "abc", files: ["own.txt"], additions: 2, deletions: 1, binaryFiles: 0 });
const Slot = { template: "<div><slot /></div>" };
const stubs = {
  SessionSectionHead: { props: ["title"], template: "<button>{{ title }}</button>" },
  Dialog: { props: ["open"], template: '<div v-if="open"><slot /></div>' },
  DialogContent: Slot, DialogTitle: { template: '<h2><slot /></h2>' }, DialogDescription: Slot,
};

it("opens the exact execution repository immediately when its change row is clicked", async () => {
  const isolated = { ...row("console"), executionPath: "/worktrees/session/console" };
  state = { rows: ref([isolated]), error: ref(""), feedback: ref(""), loading: ref(false), busy: ref(false), refresh: vi.fn(), act: vi.fn() };
  const chat = useChatStore(); chat.sessionId = "A"; chat.sessionWorkspaceId = "workspace";
  const wrapper = mount(SessionChangesSection, { attachTo: document.body, global: { stubs } });
  await wrapper.get('[data-repository="/workspace/console"]').trigger("click");
  expect(git.selectRepository).toHaveBeenCalledWith("/worktrees/session/console");
  expect(useRightPanelStore().activeTab?.kind).toBe("git");
  expect(useLayoutStore().infoOpen).toBe(false);
  wrapper.unmount();
});

it("keeps the card open and explains why another repository cannot open during a Git write", async () => {
  state = { rows: ref([row("console")]), error: ref(""), feedback: ref(""), loading: ref(false), busy: ref(false), refresh: vi.fn(), act: vi.fn() };
  const chat = useChatStore(); chat.sessionId = "A"; chat.sessionWorkspaceId = "workspace";
  useLayoutStore().infoOpen = true;
  git.mutationBusy = true;
  const wrapper = mount(SessionChangesSection, { global: { stubs } });
  await wrapper.get('[data-repository="/workspace/console"]').trigger("click");
  expect(git.selectRepository).not.toHaveBeenCalled();
  expect(useRightPanelStore().activeTab?.kind).toBe("files");
  expect(useLayoutStore().infoOpen).toBe(true);
  expect(wrapper.get('[role="status"]').text()).toContain("Git 操作正在进行");
  git.mutationBusy = false;
  await wrapper.get('[data-repository="/workspace/console"]').trigger("click");
  expect(git.selectRepository).toHaveBeenCalledWith("/workspace/console");
  wrapper.unmount();
});

it("commits with one click and does not open a confirmation dialog", async () => {
  state = { rows: ref([row("A")]), error: ref(""), feedback: ref(""), loading: ref(false), busy: ref(false), refresh: vi.fn(), act: vi.fn(async () => true) };
  const chat = useChatStore(); chat.sessionId = "A"; chat.sessionWorkspaceId = "workspace";
  const wrapper = mount(SessionChangesSection, { attachTo: document.body, global: { stubs } });
  await wrapper.get('[data-repository="/workspace/A"]').trigger("pointerenter"); await flushPromises();
  const commit = Array.from(document.querySelectorAll("button")).find(item => item.textContent?.trim() === "提交");
  expect(commit).toBeTruthy(); commit?.click(); await flushPromises();
  expect(state.act.mock.calls[0]?.slice(0, 3)).toEqual([expect.objectContaining({ name: "A" }), "commit", undefined]);
  expect(wrapper.find("h2").exists()).toBe(false);
  wrapper.unmount();
});

it("does not close a new chat's action dialog when an old chat's commit finishes late", async () => {
  let finish!: (value: boolean) => void;
  state = { rows: ref([row("A")]), error: ref(""), feedback: ref(""), loading: ref(false), busy: ref(false), refresh: vi.fn(), act: vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; })) };
  const chat = useChatStore(); chat.sessionId = "A"; chat.sessionWorkspaceId = "workspace";
  const wrapper = mount(SessionChangesSection, { attachTo: document.body, global: { stubs } });
  const click = async (text: string) => {
    const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent?.trim() === text);
    expect(button).toBeTruthy(); button?.click(); await flushPromises();
  };
  await wrapper.get('[data-repository="/workspace/A"]').trigger("pointerenter"); await flushPromises();
  await click("提交");
  expect(wrapper.find("h2").exists()).toBe(false);
  chat.sessionId = "B"; state.rows.value = [row("B")]; await flushPromises();
  await wrapper.get('[data-repository="/workspace/B"]').trigger("pointerenter"); await flushPromises();
  await click("推送");
  expect(wrapper.get("h2").text()).toBe("推送当前分支");
  finish(true); await flushPromises();
  expect(wrapper.get("h2").text()).toBe("推送当前分支");
  expect(wrapper.text()).toContain("B · main");
  wrapper.unmount();
});
