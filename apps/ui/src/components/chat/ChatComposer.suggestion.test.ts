// 建议回复（reply_suggestion）：输入框 placeholder 展示、Tab 填入、不发送。
// 覆盖：展示前提、Tab 填充、草稿优先、菜单/输入法不抢 Tab、会话隔离与迟到轮次、
// 失败/取消时保持普通 placeholder。
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ChatComposer from "@/components/chat/ChatComposer.vue";
import { setAppLocale } from "@/locales";
import { useChatStore } from "@/stores/chat";
import { useModelsStore } from "@/stores/models";

const agentRun = vi.fn();

function stubZen() {
  vi.stubGlobal("vela", {
    app: { info: vi.fn().mockResolvedValue({}) },
    models: { chatgptStatus: vi.fn().mockResolvedValue({ loggedIn: false, expiresAt: 0 }) },
    agent: {
      onEvent: vi.fn(() => () => undefined),
      run: agentRun.mockResolvedValue({ ok: true }),
    },
    session: {
      create: vi.fn(async (_workspaceId: string | null, id?: string) => ({
        id: id ?? "created",
        title: "新会话",
        workspaceId: null,
        draft: "",
        pinned: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      })),
      open: vi.fn(),
      setDraft: vi.fn(),
      rename: vi.fn(),
      setWorkspace: vi.fn(),
    },
    workspace: {
      list: vi.fn().mockResolvedValue([]),
      previewFile: vi.fn().mockResolvedValue({ kind: "text", text: "" }),
    },
    git: {
      info: vi.fn().mockResolvedValue({ repo: "", branch: "" }),
      status: vi.fn().mockResolvedValue(null),
    },
    voice: { probe: vi.fn().mockResolvedValue({ supported: false }) },
    browser: { setBounds: vi.fn().mockResolvedValue(undefined) },
  });
}

const wrappers: ReturnType<typeof mount>[] = [];

function composer() {
  const wrapper = mount(ChatComposer, {
    attachTo: document.body,
    global: {
      stubs: {
        PromptPicker: true,
        SessionModePicker: true,
        EffortSlider: true,
        ModelPicker: true,
        PermissionPicker: true,
        ContextUsagePicker: true,
        WorkspacePicker: true,
        ComposerBranchPicker: true,
        GoalChip: true,
        SkillUsageTags: true,
        QueuedMessages: true,
        AskUserCard: true,
      },
    },
  });
  wrappers.push(wrapper);
  return wrapper;
}

function editorOf(wrapper: ReturnType<typeof composer>) {
  return wrapper.get(".composer-editor");
}

function pressTab(wrapper: ReturnType<typeof composer>, init: KeyboardEventInit = {}) {
  const target = editorOf(wrapper).element as HTMLElement;
  target.focus();
  const event = new KeyboardEvent("keydown", {
    key: "Tab",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

/** 有建议、空闲、末条是助手回复：满足展示前提 */
function seedSuggestion(suggestion = "先补一个回归测试") {
  const chat = useChatStore();
  chat.messages = [
    { id: "m1", role: "assistant", content: "已修复该问题。", createdAt: 1, parts: [] },
  ];
  chat.status = "idle";
  chat.applyReplySuggestion(chat.sessionId, "round-1", suggestion);
  return chat;
}

beforeEach(() => {
  setActivePinia(createPinia());
  stubZen();
  const models = useModelsStore();
  models.selection = { providerId: "p1", modelId: "m1" };
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  setAppLocale("zh-CN");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("ChatComposer 建议回复 · 展示", () => {
  it("有建议且输入为空：placeholder 与可访问名称都是建议文本", async () => {
    const chat = seedSuggestion();
    const wrapper = composer();
    await flushPromises();

    const editor = editorOf(wrapper);
    expect(editor.attributes("data-placeholder")).toBe("先补一个回归测试");
    // ComposerEditor 的 aria-label 取自 placeholder：建议文本同时是可访问名称
    expect(editor.attributes("aria-label")).toBe("先补一个回归测试");
    expect(chat.replySuggestion?.text).toBe("先补一个回归测试");
  });

  it("待审批时不显示建议：先处理审批，占位回落普通文案", async () => {
    const chat = seedSuggestion();
    chat.pendingApproval = {
      approvalId: "a1",
      toolCallId: "t1",
      toolName: "runTerminal",
      prompt: "是否执行命令？",
    };
    const wrapper = composer();
    await flushPromises();

    expect(editorOf(wrapper).attributes("data-placeholder")).toContain("描述任务");
  });

  it("无建议（失败/取消不产生事件）：保持普通 placeholder", async () => {
    const chat = useChatStore();
    chat.messages = [{ id: "m1", role: "assistant", content: "出错了", createdAt: 1 }];
    chat.status = "error";
    const wrapper = composer();
    await flushPromises();

    const placeholder = editorOf(wrapper).attributes("data-placeholder");
    expect(placeholder).not.toBe("");
    expect(placeholder).toContain("描述任务");
  });
});

describe("ChatComposer 建议回复 · Tab 填入", () => {
  it("Tab 把建议写进正文并消费建议，不发送", async () => {
    const chat = seedSuggestion();
    const wrapper = composer();
    await flushPromises();

    const event = pressTab(wrapper);
    await flushPromises();

    expect(event.defaultPrevented).toBe(true);
    expect(chat.input).toBe("先补一个回归测试");
    expect(chat.replySuggestion).toBeNull();
    expect(agentRun).not.toHaveBeenCalled();
    // 填入后 placeholder 回落为普通文案（输入非空，视觉上也不再显示）
    expect(editorOf(wrapper).attributes("data-placeholder")).toContain("描述任务");
  });

  it("已有草稿：不显示建议，Tab 不填入也不拦截", async () => {
    const chat = seedSuggestion();
    chat.input = "我自己写的";
    const wrapper = composer();
    await flushPromises();

    expect(editorOf(wrapper).attributes("data-placeholder")).toContain("描述任务");
    const event = pressTab(wrapper);
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(chat.input).toBe("我自己写的");
  });

  it("开始键入即视为消费：建议消失后不再回来", async () => {
    const chat = seedSuggestion();
    const wrapper = composer();
    await flushPromises();

    const editor = editorOf(wrapper).element as HTMLElement;
    editor.textContent = "改";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await flushPromises();

    expect(chat.replySuggestion).toBeNull();
    expect(editorOf(wrapper).attributes("data-placeholder")).toContain("描述任务");
  });

  it("菜单打开时 Tab 走现有补全，不填入建议", async () => {
    const chat = seedSuggestion();
    const wrapper = composer();
    await flushPromises();

    const editor = editorOf(wrapper).element as HTMLElement;
    editor.focus();
    editor.textContent = "/";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await flushPromises();
    // 触发菜单后建议不再作为 placeholder
    expect(editorOf(wrapper).attributes("data-placeholder")).not.toBe("先补一个回归测试");

    pressTab(wrapper);
    await flushPromises();
    // Tab 走菜单补全（补成 /help 之类的命令），不把建议写进正文
    expect(chat.input).not.toBe("先补一个回归测试");
    expect(chat.input.startsWith("/")).toBe(true);
    // 「/」本身就是键入：建议已按消费规则消失，不会再被填入
    expect(chat.replySuggestion).toBeNull();
  });

  it("输入法组字中（isComposing）：Tab 不被拦截", async () => {
    const chat = seedSuggestion();
    const wrapper = composer();
    await flushPromises();

    const event = pressTab(wrapper, { isComposing: true });
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(chat.input).toBe("");
    expect(chat.replySuggestion?.text).toBe("先补一个回归测试");
  });

  it("compositionstart 期间（组字中）Tab 不被拦截", async () => {
    const chat = seedSuggestion();
    const wrapper = composer();
    await flushPromises();

    const editor = editorOf(wrapper).element as HTMLElement;
    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    await flushPromises();

    const event = pressTab(wrapper);
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(chat.input).toBe("");

    // 组字结束后恢复：Tab 又能填入建议
    editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await flushPromises();
    const after = pressTab(wrapper);
    await flushPromises();
    expect(after.defaultPrevented).toBe(true);
    expect(chat.input).toBe("先补一个回归测试");
  });

  it("Shift+Tab 保持键盘导航，不填入建议", async () => {
    const chat = seedSuggestion();
    const wrapper = composer();
    await flushPromises();

    const event = pressTab(wrapper, { shiftKey: true });
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(chat.input).toBe("");
  });
});

describe("ChatComposer 建议回复 · 会话隔离与迟到轮次", () => {
  it("切换会话：不串台，建议按会话读取", async () => {
    const chat = seedSuggestion();
    const wrapper = composer();
    await flushPromises();
    expect(editorOf(wrapper).attributes("data-placeholder")).toBe("先补一个回归测试");

    // 切到另一个会话（真实切换会重建消息与运行态）
    chat.messages = [];
    chat.input = "";
    chat.status = "idle";
    chat.sessionId = "other-session";
    await flushPromises();

    expect(chat.replySuggestion).toBeNull();
    expect(editorOf(wrapper).attributes("data-placeholder")).toContain("描述任务");
  });

  it("已消费轮次的迟到事件被丢弃；新一轮建议可覆盖", async () => {
    const chat = seedSuggestion("旧建议");
    chat.consumeReplySuggestion();
    chat.applyReplySuggestion(chat.sessionId, "round-1", "旧建议");
    expect(chat.replySuggestion).toBeNull();

    chat.applyReplySuggestion(chat.sessionId, "round-2", "新建议");
    expect(chat.replySuggestion?.text).toBe("新建议");
    expect(chat.replySuggestion?.roundId).toBe("round-2");
  });

  it("后台会话的建议事件不落当前会话", () => {
    const chat = useChatStore();
    chat.applyReplySuggestion("background-session", "round-9", "不该出现");
    expect(chat.replySuggestion).toBeNull();
  });
});
