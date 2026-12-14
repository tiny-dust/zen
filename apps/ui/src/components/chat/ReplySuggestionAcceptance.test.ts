// 建议回复独立验收（S1–S8）。
// 后端：reply-suggestion.ts 的真实实现（模型客户端与界面语言打桩，不触网）。
// 前端：真实 chat store + 真实 ChatComposer，事件走 createChatEventGateway 的真实分支。
//
// 后端源码在 apps/desktop，而 apps/ui 的 tsconfig 是 composite + include src/**，
// 静态跨包 import 会触发 TS6307；这里用运行期动态加载拿到同一个模块（vi.mock 仍按
// 静态路径注册，实际执行的是真实实现，不是复制品）。
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";

vi.mock("../../../../desktop/src/main/model-api", () => ({ completeOnce: vi.fn() }));
vi.mock("../../../../desktop/src/main/i18n", () => ({ currentLocale: vi.fn(async () => "zh-CN") }));

import ChatComposer from "@/components/chat/ChatComposer.vue";
import { caretOffsetIn } from "@/lib/composer-caret";
import { setAppLocale } from "@/locales";
import { useChatStore } from "@/stores/chat";
import { useModelsStore } from "@/stores/models";

interface SuggestionRequest {
  sessionId: string;
  roundId: string;
  userText: string;
  assistantText: string;
  emit: (event: unknown) => void;
}

interface BackendModule {
  REPLY_SUGGESTION_MAX_CHARS: number;
  REPLY_SUGGESTION_HARD_LIMIT: number;
  sanitizeReplySuggestion(raw: unknown): string | null;
  shouldRequestReplySuggestion(input: {
    doneReason?: string;
    assistantText: string;
    runtimeCli?: string;
  }): boolean;
  ReplySuggestionCoordinator: new (deps: {
    complete: (input: { system: string; prompt: string }) => Promise<string>;
    locale: () => Promise<"zh" | "en">;
  }) => {
    beginRound(sessionId: string): string;
    request(input: SuggestionRequest): void;
  };
}

const BACKEND_PATH = ["..", "..", "..", "..", "desktop", "src", "main", "reply-suggestion.ts"].join("/");
const BACKEND_URL = new URL(BACKEND_PATH, import.meta.url).href;
const backend = (await import(BACKEND_URL)) as BackendModule;

/** 生成是 fire-and-forget：让已排队的 Promise 回调跑完 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeCoordinator(complete: () => Promise<string>, locale: () => Promise<"zh" | "en"> = async () => "zh") {
  return new backend.ReplySuggestionCoordinator({ complete: vi.fn(complete), locale });
}

function suggestionInput(sessionId: string, roundId: string) {
  const emit = vi.fn<(event: unknown) => void>();
  return {
    sessionId,
    roundId,
    userText: "修一下登录",
    assistantText: "已修好，并补了回归测试。",
    emit,
  };
}

describe("S1 触发条件（真实门控 + 真实协调器）", () => {
  it("加载到的是真实后端实现（常量与真实源码一致，不是复制品）", () => {
    expect(backend.REPLY_SUGGESTION_MAX_CHARS).toBe(40);
    expect(backend.REPLY_SUGGESTION_HARD_LIMIT).toBe(80);
  });

  it("done(stop) 且有正文：放行并产出一条事件（sessionId / roundId / text）", async () => {
    expect(backend.shouldRequestReplySuggestion({ doneReason: "stop", assistantText: "已修好" })).toBe(true);
    const coordinator = makeCoordinator(async () => "补一个回归测试");
    const roundId = coordinator.beginRound("s1");
    const input = suggestionInput("s1", roundId);
    coordinator.request(input);
    await flush();
    expect(input.emit).toHaveBeenCalledWith({
      type: "reply_suggestion",
      sessionId: "s1",
      roundId,
      text: "补一个回归测试",
    });
  });

  it("取消 / 报错 / 步数上限 / 待审批（无 done）/ 空正文 / 外部 CLI：门控拒绝", () => {
    const blocked = [
      { doneReason: "cancelled", assistantText: "中断了", runtimeCli: undefined },
      { doneReason: "error", assistantText: "报错了", runtimeCli: undefined },
      { doneReason: "max_steps", assistantText: "到上限了", runtimeCli: undefined },
      // 待审批时 run 停在 paused，没有 done(stop)
      { doneReason: undefined, assistantText: "等审批", runtimeCli: undefined },
      { doneReason: "stop", assistantText: "   \n ", runtimeCli: undefined },
      { doneReason: "stop", assistantText: "改好了", runtimeCli: "claude" },
    ];
    for (const input of blocked) {
      const label = `${String(input.doneReason)}/${input.runtimeCli ?? "-"}/${JSON.stringify(input.assistantText)}`;
      expect(backend.shouldRequestReplySuggestion(input), label).toBe(false);
    }
    // 调用点在 agent-runner：只在 shouldRequestReplySuggestion 为真时才 scheduleReplySuggestion，
    // agent-runner.test.ts「建议回复触发」另覆盖 stop / cancelled 两条真实分支。
  });
});

describe("S7 危险内容被后端过滤（真实 sanitize）", () => {
  it("破坏性命令 / git 写操作 / 装依赖 / sudo / 命令行一律丢弃", () => {
    const dangerous = [
      "先 rm -rf node_modules 再重装",
      "git reset --hard 回到上一版",
      "改完直接 git push",
      "npm i 一下再跑",
      "sudo 改 hosts",
      "curl 这个接口看看",
    ];
    for (const text of dangerous) {
      expect(backend.sanitizeReplySuggestion(text), text).toBeNull();
    }
  });

  it("正常祈使句保留，不误杀", () => {
    for (const text of ["先补一个回归测试再修这个问题", "把结论整理成一张对比表", "再看看错误分支的断言"]) {
      expect(backend.sanitizeReplySuggestion(text), text).toBe(text);
    }
  });
});

describe("S8 超长 / 空文本丢弃，生成失败静默（真实实现）", () => {
  it("超硬上限与空文本返回 null；超过目标长度则截断", () => {
    expect(backend.sanitizeReplySuggestion("字".repeat(backend.REPLY_SUGGESTION_HARD_LIMIT + 1))).toBeNull();
    expect(backend.sanitizeReplySuggestion("")).toBeNull();
    expect(backend.sanitizeReplySuggestion(" \n\t ")).toBeNull();
    const medium = backend.sanitizeReplySuggestion("先补一个回归测试".repeat(8));
    expect(medium).not.toBeNull();
    expect(Array.from(medium ?? "").length).toBeLessThanOrEqual(backend.REPLY_SUGGESTION_MAX_CHARS);
  });

  it("模型报错 / 输出为空：不抛错、不发事件；语言读取失败回落中文仍能生成", async () => {
    const failing = makeCoordinator(() => Promise.reject(new Error("请求超时（8 秒）")));
    const failingInput = suggestionInput("s1", failing.beginRound("s1"));
    expect(() => failing.request(failingInput)).not.toThrow();
    await flush();
    expect(failingInput.emit).not.toHaveBeenCalled();

    const emptied = makeCoordinator(async () => "   ");
    const emptyInput = suggestionInput("s1", emptied.beginRound("s1"));
    emptied.request(emptyInput);
    await flush();
    expect(emptyInput.emit).not.toHaveBeenCalled();

    const localeFails = makeCoordinator(
      async () => "把结论整理成对比表",
      () => Promise.reject(new Error("settings unavailable")),
    );
    const localeInput = suggestionInput("s1", localeFails.beginRound("s1"));
    localeFails.request(localeInput);
    await flush();
    expect(localeInput.emit).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 前端：真实 store + 真实 ChatComposer
// ---------------------------------------------------------------------------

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
  const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

/** 空闲、末条是助手回复：满足展示前提 */
function seedConversation() {
  const chat = useChatStore();
  chat.messages = [{ id: "m1", role: "assistant", content: "已修复该问题。", createdAt: 1, parts: [] }];
  chat.status = "idle";
  return chat;
}

/** 走真实事件分支：gateway → chat.replySuggestion → store 按会话分桶 */
function deliver(
  chat: ReturnType<typeof useChatStore>,
  text: string,
  roundId = "round-1",
  sessionId = chat.sessionId,
) {
  chat.handleStreamEvent({ type: "reply_suggestion", sessionId, roundId, text });
}

beforeEach(() => {
  setActivePinia(createPinia());
  stubZen();
  useModelsStore().selection = { providerId: "p1", modelId: "m1" };
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  setAppLocale("zh-CN");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("S2 空输入框把建议显示为 placeholder", () => {
  it("placeholder 与 aria-label 同步为建议文本，且不写成正文", async () => {
    const chat = seedConversation();
    deliver(chat, "先补一个回归测试");
    const wrapper = composer();
    await flushPromises();

    const editor = editorOf(wrapper);
    expect(editor.attributes("data-placeholder")).toBe("先补一个回归测试");
    expect(editor.attributes("aria-label")).toBe("先补一个回归测试");
    expect(chat.input).toBe("");
    expect(editor.element.textContent?.trim() ?? "").toBe("");
  });
});

describe("S3 Tab 填入正文：拦截发送、清空建议、光标置尾", () => {
  it("Tab 把建议写进正文、清空建议、不发送、光标在末尾", async () => {
    const chat = seedConversation();
    const text = "先补一个回归测试";
    deliver(chat, text);
    const wrapper = composer();
    await flushPromises();

    const editorEl = editorOf(wrapper).element as HTMLElement;
    editorEl.focus();
    const event = pressTab(wrapper);
    await flushPromises();
    await nextTick();

    expect(event.defaultPrevented).toBe(true);
    expect(chat.input).toBe(text);
    expect(chat.replySuggestion).toBeNull();
    expect(agentRun).not.toHaveBeenCalled();
    expect(editorOf(wrapper).element.textContent).toBe(text);
    expect(document.activeElement).toBe(editorEl);
    // caretOffsetIn 对「选区不在编辑器内」会回落文本长度，先确认选区真在编辑器内，避免假通过
    const selection = window.getSelection();
    expect(selection?.rangeCount).toBe(1);
    expect(editorEl.contains(selection!.getRangeAt(0).startContainer)).toBe(true);
    expect(caretOffsetIn(editorEl)).toBe(text.length);
    // 输入非空后 placeholder 回落普通文案
    expect(editorOf(wrapper).attributes("data-placeholder")).toContain("描述任务");
  });
});

describe("S4 有草稿时不显示建议、Tab 不覆盖草稿", () => {
  it("草稿优先：placeholder 普通、Tab 不拦截、正文不变", async () => {
    const chat = seedConversation();
    chat.input = "我自己写的草稿";
    deliver(chat, "先补一个回归测试");
    const wrapper = composer();
    await flushPromises();

    expect(editorOf(wrapper).attributes("data-placeholder")).toContain("描述任务");
    const event = pressTab(wrapper);
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(chat.input).toBe("我自己写的草稿");
    expect(chat.replySuggestion?.text).toBe("先补一个回归测试");
  });
});

describe("S5 菜单 / 输入法 / 修饰键 / 焦点不在编辑器：Tab 不被拦截", () => {
  it("斜杠菜单打开：不把建议当 placeholder，Tab 不填入建议", async () => {
    const chat = seedConversation();
    const wrapper = composer();
    await flushPromises();

    const editor = editorOf(wrapper).element as HTMLElement;
    editor.focus();
    editor.textContent = "/";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await flushPromises();
    // 建议迟到（菜单已开）：仍不得占用 placeholder
    deliver(chat, "先补一个回归测试");
    await flushPromises();
    expect(editorOf(wrapper).attributes("data-placeholder")).not.toBe("先补一个回归测试");

    pressTab(wrapper);
    await flushPromises();
    expect(chat.input).not.toBe("先补一个回归测试");
  });

  it("IME 组字中（isComposing / compositionstart）：Tab 不拦截", async () => {
    const chat = seedConversation();
    deliver(chat, "先补一个回归测试");
    const wrapper = composer();
    await flushPromises();

    const editor = editorOf(wrapper).element as HTMLElement;
    editor.focus();
    const composingEvent = pressTab(wrapper, { isComposing: true });
    await flushPromises();
    expect(composingEvent.defaultPrevented).toBe(false);
    expect(chat.input).toBe("");

    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    await flushPromises();
    const duringComposition = pressTab(wrapper);
    await flushPromises();
    expect(duringComposition.defaultPrevented).toBe(false);
    expect(chat.input).toBe("");
    expect(chat.replySuggestion?.text).toBe("先补一个回归测试");
  });

  it("Shift+Tab 保持键盘导航", async () => {
    const chat = seedConversation();
    deliver(chat, "先补一个回归测试");
    const wrapper = composer();
    await flushPromises();

    const event = pressTab(wrapper, { shiftKey: true });
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(chat.input).toBe("");
  });

  it("编辑器未聚焦：Tab 不被拦截", async () => {
    const chat = seedConversation();
    deliver(chat, "先补一个回归测试");
    const wrapper = composer();
    await flushPromises();

    (document.activeElement as HTMLElement | null)?.blur();
    const event = pressTab(wrapper);
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(chat.input).toBe("");
    expect(chat.replySuggestion?.text).toBe("先补一个回归测试");
  });
});

describe("S6 跨会话隔离、迟到轮次、新一轮覆盖", () => {
  it("切会话不串台：旧会话的建议不跟过来，后台会话事件不落当前会话", async () => {
    const chat = seedConversation();
    deliver(chat, "A 会话的建议", "round-a");
    expect(chat.replySuggestion?.text).toBe("A 会话的建议");

    chat.sessionId = "session-b";
    await flushPromises();
    expect(chat.replySuggestion).toBeNull();

    // 切走后 A 的（迟到）事件被丢弃
    deliver(chat, "A 会话的建议", "round-a", "session-a");
    expect(chat.replySuggestion).toBeNull();

    // 切回 A：没被写入，仍然没有串台
    chat.sessionId = "session-a";
    await flushPromises();
    expect(chat.replySuggestion).toBeNull();

    // 无关的后台会话同样丢弃
    deliver(chat, "后台会话的建议", "round-bg", "background-session");
    expect(chat.replySuggestion).toBeNull();
  });

  it("已消费轮次的迟到事件被丢弃；同会话新一轮覆盖旧建议", () => {
    const chat = seedConversation();
    deliver(chat, "旧建议", "round-1");
    chat.consumeReplySuggestion();
    expect(chat.replySuggestion).toBeNull();

    deliver(chat, "旧建议", "round-1");
    expect(chat.replySuggestion).toBeNull();

    deliver(chat, "新建议", "round-2");
    expect(chat.replySuggestion?.text).toBe("新建议");
    expect(chat.replySuggestion?.roundId).toBe("round-2");
  });

  it("迟到回调在后端就被丢弃：新一轮 beginRound 后旧轮次结果不上屏", async () => {
    let resolveComplete: ((text: string) => void) | undefined;
    const coordinator = makeCoordinator(
      () =>
        new Promise<string>((resolve) => {
          resolveComplete = resolve;
        }),
    );
    const chat = seedConversation();
    const staleInput = suggestionInput(chat.sessionId, coordinator.beginRound(chat.sessionId));
    coordinator.request(staleInput);
    await flush();

    // 用户又发了一条：新一轮开始
    coordinator.beginRound(chat.sessionId);
    resolveComplete?.("上一轮的建议");
    await flush();
    expect(staleInput.emit).not.toHaveBeenCalled();
    expect(chat.replySuggestion).toBeNull();
  });
});

describe("S8 前端静默：建议事件不改消息 / 运行态 / statusText", () => {
  it("收到 reply_suggestion 只落建议，不动状态", async () => {
    const chat = seedConversation();
    chat.statusText = "已完成";
    const wrapper = composer();
    await flushPromises();

    const before = chat.messages.length;
    deliver(chat, "先补一个回归测试");
    await flushPromises();

    expect(chat.messages).toHaveLength(before);
    expect(chat.status).toBe("idle");
    expect(chat.statusText).toBe("已完成");
    expect(chat.lastError).toBe("");
  });

  it("没有建议（生成失败/取消）：保持普通 placeholder", async () => {
    const chat = seedConversation();
    const wrapper = composer();
    await flushPromises();
    expect(editorOf(wrapper).attributes("data-placeholder")).toContain("描述任务");
    expect(chat.replySuggestion).toBeNull();
  });
});
