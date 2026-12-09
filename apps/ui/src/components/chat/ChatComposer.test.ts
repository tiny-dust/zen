// 复现/回归：会话输入框 Enter 键与点击发送都无反应。
// 挂载真实 ChatComposer（含 ComposerEditor），走「输入 → Enter / 点击」完整绑定链路，
// 断言 agent.run 被调起。store 层测试（chat-send 等）只覆盖 send() 本身，覆盖不到
// update:modelValue → input 同步、keydown 拦截、发送按钮 disabled 这段 UI 绑定。
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ChatComposer from "@/components/chat/ChatComposer.vue";
import { hasOpenOverlayLayer } from "@/composables/useBrowserOverlayAutoGuard";
import { setAppLocale } from "@/locales";
import { useAgentsStore } from "@/stores/agents";
import { useBrowserStore } from "@/stores/browser";
import { useChatStore } from "@/stores/chat";
import { useModelsStore } from "@/stores/models";
import { useSkillUsageStore } from "@/stores/skill-usage";

import type { ProviderSummary } from "@zen/shared";

const agentRun = vi.fn();
const chatgptStatus = vi.fn();

function stubZen() {
  vi.stubGlobal("zen", {
    app: { info: vi.fn().mockResolvedValue({}) },
    models: { chatgptStatus: chatgptStatus.mockReset().mockResolvedValue({ loggedIn: false, expiresAt: 0 }) },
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
      previewFile: vi.fn().mockResolvedValue({ kind: "image", dataUrl: "data:image/png;base64,AA==", size: 512 }),
      list: vi.fn().mockResolvedValue([
        {
          id: "common",
          name: "公共区",
          kind: "common",
          path: null,
          archived: false,
          pinned: false,
          sessions: [],
        },
      ]),
    },
    git: {
      info: vi.fn().mockResolvedValue({ repo: "", branch: "" }),
      status: vi.fn().mockResolvedValue(null),
    },
    voice: { probe: vi.fn().mockResolvedValue({ supported: false }) },
    browser: {
      screenshot: vi.fn().mockResolvedValue({ ok: true, path: "/cache/browser-shot.png" }),
      setBounds: vi.fn().mockResolvedValue(undefined),
    },
  });
}

const wrappers: ReturnType<typeof mount>[] = [];

/** 挂载 ChatComposer；传 `{ Xxx: false }` 取消默认 stub，让该组件真实渲染（顺序断言需要） */
function composer(stubOverrides: Record<string, boolean> = {}) {
  const wrapper = mount(ChatComposer, {
    attachTo: document.body,
    global: {
      // 外围选单（模型/权限/模式等）与本次断言无关，stub 掉减少挂载面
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
        DelegationSummary: true,
        QueuedMessages: true,
        AskUserCard: true,
        ...stubOverrides,
      },
    },
  });
  wrappers.push(wrapper);
  return wrapper;
}

/** 在 contenteditable 里打字：直接改 textContent 后派发 input，走 onInput → update:modelValue */
function type(wrapper: ReturnType<typeof composer>, text: string) {
  const editor = wrapper.get(".composer-editor").element;
  editor.textContent = text;
  editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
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

describe("ChatComposer Fast", () => {
  const selector = "button[aria-pressed][aria-description]";
  const provider: ProviderSummary = {
    id: "p1", name: "Test account", protocol: "openai-responses", baseUrl: "", enabled: true,
    authMode: "chatgpt-oauth", hasApiKey: false, apiKeyMask: "", createdAt: 1, updatedAt: 1,
    models: [{ id: "m1", name: "Test model", enabled: true }],
  };

  async function sendFromComposer(wrapper: ReturnType<typeof composer>) {
    type(wrapper, "你好");
    await wrapper.get(".composer-editor").trigger("keydown", { key: "Enter" });
    await flushPromises();
  }

  it("Codex OAuth 默认关闭，开启才发送 fastMode，切换会话后复位", async () => {
    useModelsStore().providers = [provider];
    chatgptStatus.mockResolvedValue({ loggedIn: true, profile: "codex", expiresAt: 0 });
    const wrapper = composer();
    await flushPromises();
    const fast = wrapper.get(selector);
    expect(fast.text()).toBe("Fast");
    expect(fast.attributes("aria-description")).toContain("额度");
    expect(fast.attributes("aria-pressed")).toBe("false");

    await sendFromComposer(wrapper);
    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(agentRun.mock.calls[0][0]).not.toHaveProperty("fastMode");

    const chat = useChatStore();
    chat.status = "idle";
    await fast.trigger("click");
    expect(fast.attributes("aria-pressed")).toBe("true");
    await sendFromComposer(wrapper);
    expect(agentRun).toHaveBeenCalledTimes(2);
    expect(agentRun.mock.calls[1][0]).toMatchObject({ providerId: "p1", fastMode: true });

    chat.status = "idle";
    await fast.trigger("click");
    expect(fast.attributes("aria-pressed")).toBe("false");
    await sendFromComposer(wrapper);
    expect(agentRun).toHaveBeenCalledTimes(3);
    expect(agentRun.mock.calls[2][0]).not.toHaveProperty("fastMode");

    await fast.trigger("click");
    await chat.newTask();
    await flushPromises();
    expect(wrapper.get(selector).attributes("aria-pressed")).toBe("false");

    chat.sessionRuntimeCli = "codex";
    await wrapper.vm.$nextTick();
    expect(wrapper.find(selector).exists()).toBe(false);
  });

  it.each([
    { loggedIn: true, profile: "zen" },
    { loggedIn: true },
    { loggedIn: false, profile: "codex" },
  ])("不依据供应商名开启 Fast：%o", async (auth) => {
    useModelsStore().providers = [{ ...provider, name: "Codex" }];
    chatgptStatus.mockResolvedValue({ ...auth, expiresAt: 0 });
    const wrapper = composer();
    await flushPromises();
    expect(chatgptStatus).toHaveBeenCalledWith("p1");
    expect(wrapper.find(selector).exists()).toBe(false);
    await sendFromComposer(wrapper);
    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(agentRun.mock.calls[0][0]).not.toHaveProperty("fastMode");
  });

  it("发送前重新确认登录状态，已失效时不发送 Fast", async () => {
    useModelsStore().providers = [provider];
    chatgptStatus.mockResolvedValueOnce({ loggedIn: true, profile: "codex", expiresAt: 0 });
    const wrapper = composer();
    await flushPromises();
    await wrapper.get(selector).trigger("click");
    await sendFromComposer(wrapper);
    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(agentRun.mock.calls[0][0]).not.toHaveProperty("fastMode");
    expect(wrapper.find(selector).exists()).toBe(false);
  });
});

describe("ChatComposer 发送交互", () => {
  it("高级控制按需展开，常用发送操作保持可见", async () => {
    const wrapper = composer();
    const more = wrapper.get('button[aria-controls="composer-advanced-options"]');

    expect(more.attributes("aria-expanded")).toBe("false");
    expect(wrapper.find("session-mode-picker-stub").exists()).toBe(false);
    expect(wrapper.find("model-picker-stub").exists()).toBe(true);
    expect(wrapper.get('button[aria-label="添加文件"]')).toBeTruthy();

    await more.trigger("click");
    expect(more.attributes("aria-expanded")).toBe("true");
    expect(wrapper.find("session-mode-picker-stub").exists()).toBe(true);
  });

  it("工作流入口位于高级底栏右侧，并随语言切换", async () => {
    const wrapper = composer();
    expect(wrapper.find('button[aria-label="工作流"]').exists()).toBe(false);

    await wrapper.get('button[aria-controls="composer-advanced-options"]').trigger("click");
    const button = wrapper.get('button[aria-label="工作流"]');
    // 断言语义而非相邻结构：工作流入口在高级区里可见、可访问、点击即抛事件
    // （窄底栏只留图标，文案走 aria-label / title）
    expect(button.attributes("title")).toBe("工作流");
    expect(button.attributes("aria-label")).toBe("工作流");
    await button.trigger("click");
    expect(wrapper.emitted("openWorkflow")).toHaveLength(1);

    setAppLocale("en-US");
    await wrapper.vm.$nextTick();
    expect(wrapper.get('button[aria-label="Workflows"]').attributes("title")).toBe("Workflows");
  });

  it("推理模型的思考强度常驻模型左侧，非推理模型不显示且高级区不重复", async () => {
    const models = useModelsStore();
    const provider: ProviderSummary = {
      id: "p1", name: "Test", protocol: "openai-chat", baseUrl: "", enabled: true,
      hasApiKey: false, apiKeyMask: "", createdAt: 1, updatedAt: 1,
      models: [
        { id: "m1", name: "Reasoner", enabled: true, capabilities: { reasoning: true, reasoningEfforts: ["low", "high"] } },
        { id: "m2", name: "Plain", enabled: true, capabilities: { reasoning: false } },
      ],
    };
    models.providers = [provider];
    const wrapper = composer();
    const effort = wrapper.get("effort-slider-stub");
    const picker = wrapper.get("model-picker-stub");
    expect(effort.element.nextElementSibling).toBe(picker.element);
    expect(effort.attributes("allowed")).toBe("low,high");

    await wrapper.get('button[aria-controls="composer-advanced-options"]').trigger("click");
    expect(wrapper.findAll("effort-slider-stub")).toHaveLength(1);
    models.selection = { providerId: "p1", modelId: "m2" };
    await wrapper.vm.$nextTick();
    expect(wrapper.find("effort-slider-stub").exists()).toBe(false);
  });

  it("窄底栏收起更多选项的文字，保留可访问名称和模型入口", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const wrapper = composer();
    const more = wrapper.get('button[aria-controls="composer-advanced-options"]');
    expect(more.text()).toBe("");
    expect(more.attributes("aria-label")).toBe("更多选项");
    expect(wrapper.get("model-picker-stub").attributes("compact")).toBe("true");

    // 工具栏永不换行：窄到文字放不下时收成 icon，而不是折成两行
    const bar = wrapper.get("[data-composer-bar]");
    expect(bar.classes()).toEqual(expect.arrayContaining(["flex", "flex-nowrap"]));
    expect(bar.classes()).not.toContain("flex-wrap");

    // 专家模式也收成 icon，图标统一 18px，可访问名称保留
    const expert = wrapper.get('button[aria-label="专家模式"]');
    expect(expert.text()).toBe("");
    expect(expert.get("svg").classes()).toContain("size-[18px]");
  });

  it("底栏中的模型菜单打开时不被工具栏裁剪", async () => {
    const provider: ProviderSummary = {
      id: "p1", name: "Test", protocol: "openai-chat", baseUrl: "", enabled: true,
      hasApiKey: false, apiKeyMask: "", createdAt: 1, updatedAt: 1,
      models: [{ id: "m1", name: "Reasoner", enabled: true }],
    };
    useModelsStore().providers = [provider];
    Object.assign(window.zen!.models, {
      list: vi.fn().mockResolvedValue([provider]),
      selection: vi.fn().mockResolvedValue({ providerId: "p1", modelId: "m1" }),
    });
    const wrapper = composer({ ModelPicker: false });
    await wrapper.get('[data-composer-bar] button[aria-label^="计划 "]').trigger("click");
    await flushPromises();

    const menu = wrapper.get('[role="listbox"]');
    expect(menu.text()).toContain("Reasoner");
    const bar = wrapper.get("[data-composer-bar]");
    expect(bar.classes()).not.toContain("overflow-hidden");
    expect(bar.classes()).not.toContain("overflow-clip");
  });

  it("输入后 Enter 发送：agent.run 被调起", async () => {
    const wrapper = composer();
    type(wrapper, "你好");
    await wrapper.vm.$nextTick();

    const editor = wrapper.get(".composer-editor");
    await editor.trigger("keydown", { key: "Enter" });

    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(agentRun.mock.calls[0][0]).toMatchObject({ userMessage: "你好" });
  });

  it("输入后点击发送按钮：agent.run 被调起", async () => {
    const wrapper = composer();
    type(wrapper, "你好");
    await wrapper.vm.$nextTick();

    const sendButton = wrapper
      .findAll("button")
      .find((button) => button.attributes("aria-label")?.includes("发送") || button.text().includes("发送"));
    expect(sendButton).toBeTruthy();
    expect(sendButton!.attributes("disabled")).toBeUndefined();

    await sendButton!.trigger("click");
    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(agentRun.mock.calls[0][0]).toMatchObject({ userMessage: "你好" });
  });

  it("浏览器截图在输入区显示图片缩略图，并作为图片附件发送", async () => {
    const wrapper = composer();
    const browser = useBrowserStore();
    const chat = useChatStore();
    browser.showHome = false;

    await browser.takeScreenshot();
    await vi.waitFor(() => {
      expect(wrapper.get('img[alt="browser-shot.png"]').attributes("src")).toBe("data:image/png;base64,AA==");
    });
    expect(wrapper.get(".composer-editor").text()).not.toContain("/cache/browser-shot.png");
    expect(chat.attachments).toEqual([
      expect.objectContaining({ name: "browser-shot.png", path: "/cache/browser-shot.png", isImage: true }),
    ]);

    await chat.send();
    expect(agentRun).toHaveBeenCalledWith(expect.objectContaining({
      attachments: [{ name: "browser-shot.png", path: "/cache/browser-shot.png" }],
    }));
  });

  it("空输入时发送按钮禁用，Enter 不发消息", async () => {
    const wrapper = composer();
    await wrapper.vm.$nextTick();

    const sendButton = wrapper
      .findAll("button")
      .find((button) => button.attributes("aria-label")?.includes("发送") || button.text().includes("发送"));
    expect(sendButton).toBeTruthy();
    expect(sendButton!.attributes("disabled")).toBeDefined();

    await wrapper.get(".composer-editor").trigger("keydown", { key: "Enter" });
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("工具栏常驻底座与权限入口；账号入口已移除（账号在设置页管理）", async () => {
    const wrapper = composer();
    await flushPromises();

    // 默认底座是 Zen 内置（API 模型），按钮上给出真实名称
    expect(wrapper.get('button[aria-label="底座：Vela 内置"]')).toBeTruthy();
    // 权限模式从高级区提到常驻工具栏，只出现一次
    expect(wrapper.findAll("permission-picker-stub")).toHaveLength(1);
    expect(wrapper.find('button[aria-label^="账号"]').exists()).toBe(false);

    // 即使是已登录的 OAuth 供应商，工具栏也不再挂邮箱（避免长文案把右侧模型与发送挤换行）
    chatgptStatus.mockResolvedValue({ loggedIn: true, email: "dev@example.com", expiresAt: 0 });
    useModelsStore().providers = [
      {
        id: "p1", name: "Test account", protocol: "openai-responses", baseUrl: "", enabled: true,
        authMode: "chatgpt-oauth", hasApiKey: false, apiKeyMask: "", createdAt: 1, updatedAt: 1,
        models: [{ id: "m1", name: "Test model", enabled: true }],
      },
    ];
    await flushPromises();
    expect(wrapper.find('button[aria-label^="账号"]').exists()).toBe(false);
  });

  it.each(["/", "#"])("输入 %s 唤起建议列表时，仅与浏览器相交才隐藏视图", async (trigger) => {
    const wrapper = composer();
    const browser = useBrowserStore();
    browser.viewRect = { x: 800, y: 48, width: 400, height: 600 };

    type(wrapper, trigger);
    await wrapper.vm.$nextTick();
    const list = wrapper.get('[role="listbox"][data-browser-overlay-geometry]');
    expect(hasOpenOverlayLayer()).toBe(false);
    list.element.getBoundingClientRect = () => ({
      left: 300, right: 700, top: 300, bottom: 420, width: 400, height: 120,
    }) as DOMRect;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    expect(browser.overlayDepth).toBe(0);

    list.element.getBoundingClientRect = () => ({
      left: 700, right: 900, top: 300, bottom: 420, width: 200, height: 120,
    }) as DOMRect;
    window.dispatchEvent(new Event("resize"));
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    expect(browser.overlayDepth).toBe(1);

    await wrapper.get(".composer-editor").trigger("keydown", { key: "Escape" });
    expect(browser.overlayDepth).toBe(0);
  });
});

// 计划模式的批准按钮不再是「点了就发送」：只把「批准执行」填进正文（可编辑、保留草稿与附件），
// 由用户自己回车/点发送。指令字面量与 store/main 判定同源（@zen/shared PLAN_APPROVAL_MESSAGE）。
describe("ChatComposer 计划批准填入正文", () => {
  const APPROVE = "批准执行";
  const imageAttachment = {
    id: "att-1",
    name: "shot.png",
    path: "/cache/shot.png",
    size: 1024,
    isImage: true,
  };

  /** 计划产出后（末条是 assistant）+ 空闲 + plan 模式：满足批准按钮的展示前提 */
  function seedPlanReady() {
    const chat = useChatStore();
    chat.messages = [
      { id: "m1", role: "assistant", content: "计划如下", createdAt: 1, parts: [] },
    ];
    chat.sessionMode = "plan";
    chat.status = "idle";
    return chat;
  }

  function approveButton(wrapper: ReturnType<typeof composer>) {
    return wrapper.get(`button[aria-label="${APPROVE}"]`);
  }

  function editorText(wrapper: ReturnType<typeof composer>) {
    return wrapper.get(".composer-editor").element.textContent ?? "";
  }

  /** 编辑器当前光标在源文本上的偏移 */
  function caretOffset(wrapper: ReturnType<typeof composer>) {
    const el = wrapper.get(".composer-editor").element;
    const range = window.getSelection()?.getRangeAt(0);
    if (!range) {
      return -1;
    }
    const probe = document.createRange();
    probe.selectNodeContents(el);
    probe.setEnd(range.startContainer, range.startOffset);
    return probe.toString().length;
  }

  /** 把光标放到纯文本编辑器的指定偏移（模拟用户点进正文中间） */
  function placeCaret(wrapper: ReturnType<typeof composer>, offset: number) {
    const el = wrapper.get(".composer-editor").element as HTMLElement;
    el.focus();
    const range = document.createRange();
    range.setStart(el.firstChild as Node, offset);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }

  it("点击只把批准指令填进正文、光标落尾并聚焦，不发送也不直接批准", async () => {
    const wrapper = composer();
    await flushPromises();
    const chat = seedPlanReady();
    const approve = vi.spyOn(chat, "approvePlan");
    await wrapper.vm.$nextTick();

    await approveButton(wrapper).trigger("click");
    await wrapper.vm.$nextTick();

    expect(editorText(wrapper)).toBe(APPROVE);
    expect(chat.input).toBe(APPROVE);
    expect(approve).not.toHaveBeenCalled();
    expect(agentRun).not.toHaveBeenCalled();
    expect(chat.sessionMode).toBe("plan");
    // 光标落在文字末尾，且焦点回到输入框（用户可直接继续编辑/回车发送）
    expect(document.activeElement).toBe(wrapper.get(".composer-editor").element);
    expect(caretOffset(wrapper)).toBe(APPROVE.length);
  });

  it("草稿非空且光标在中间时，指令仍落在正文开头（不覆盖草稿）", async () => {
    const wrapper = composer();
    await flushPromises();
    const chat = seedPlanReady();
    await wrapper.vm.$nextTick();

    type(wrapper, "补充说明AB");
    await wrapper.vm.$nextTick();
    placeCaret(wrapper, 4);

    await approveButton(wrapper).trigger("click");
    await wrapper.vm.$nextTick();

    const expected = `${APPROVE}\n补充说明AB`;
    expect(chat.input).toBe(expected);
    expect(editorText(wrapper)).toBe(expected);
    // main / store 的判定口径：trim 后以指令开头才算批准（光标位置不再影响结果）
    expect(chat.input.trim().startsWith(APPROVE)).toBe(true);
    expect(chat.input).toContain("补充说明AB");
    // 光标落尾：草稿保持完整，用户可直接回车发送
    expect(caretOffset(wrapper)).toBe(expected.length);
  });

  it("正文里已有批准指令时不重复叠加", async () => {
    const wrapper = composer();
    await flushPromises();
    const chat = seedPlanReady();
    await wrapper.vm.$nextTick();

    type(wrapper, APPROVE);
    await wrapper.vm.$nextTick();

    await approveButton(wrapper).trigger("click");
    await wrapper.vm.$nextTick();

    expect(editorText(wrapper)).toBe(APPROVE);
    expect(chat.input).toBe(APPROVE);
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("填入批准指令不清草稿、不动已选附件", async () => {
    const wrapper = composer();
    await flushPromises();
    const chat = seedPlanReady();
    chat.attachments = [imageAttachment];
    await wrapper.vm.$nextTick();

    type(wrapper, "补充说明：");
    await wrapper.vm.$nextTick();

    await approveButton(wrapper).trigger("click");
    await wrapper.vm.$nextTick();

    expect(editorText(wrapper)).toBe(`${APPROVE}\n补充说明：`);
    expect(chat.attachments).toHaveLength(1);
    expect(chat.attachments[0]).toMatchObject({ name: "shot.png", path: "/cache/shot.png" });
    expect(wrapper.find("[data-composer-attachments]").exists()).toBe(true);
  });

  it("指令已在正文末尾时同样视为已填，不重复插入", async () => {
    const wrapper = composer();
    await flushPromises();
    const chat = seedPlanReady();
    await wrapper.vm.$nextTick();

    const draft = `补充说明\n${APPROVE}`;
    type(wrapper, draft);
    await wrapper.vm.$nextTick();

    await approveButton(wrapper).trigger("click");
    await wrapper.vm.$nextTick();

    expect(chat.input).toBe(draft);
    expect(editorText(wrapper)).toBe(draft);
  });

  it("填入后由用户手动回车才发出去，并回到互动模式", async () => {
    const wrapper = composer();
    await flushPromises();
    const chat = seedPlanReady();
    await wrapper.vm.$nextTick();

    await approveButton(wrapper).trigger("click");
    await wrapper.vm.$nextTick();
    expect(agentRun).not.toHaveBeenCalled();

    await wrapper.get(".composer-editor").trigger("keydown", { key: "Enter" });
    await flushPromises();

    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(agentRun.mock.calls[0][0]).toMatchObject({ userMessage: APPROVE });
    expect(chat.sessionMode).toBe("interactive");
  });

  it("有草稿时手动回车发送也走批准链路：userMessage 以指令开头、不靠 approvePlan 标记", async () => {
    const wrapper = composer();
    await flushPromises();
    const chat = seedPlanReady();
    await wrapper.vm.$nextTick();

    type(wrapper, "顺便把日志补上");
    await wrapper.vm.$nextTick();

    await approveButton(wrapper).trigger("click");
    await wrapper.vm.$nextTick();
    expect(agentRun).not.toHaveBeenCalled();

    await wrapper.get(".composer-editor").trigger("keydown", { key: "Enter" });
    await flushPromises();

    expect(agentRun).toHaveBeenCalledTimes(1);
    const request = agentRun.mock.calls[0][0] as { userMessage: string; approvePlan?: boolean };
    // main 侧按字符串开头识别批准，因此这里必须靠文本命中，而不是走 approvePlan 快捷标记
    expect(request.userMessage.trim().startsWith(APPROVE)).toBe(true);
    expect(request.userMessage).toContain("顺便把日志补上");
    expect(request.approvePlan).toBeUndefined();
    expect(chat.sessionMode).toBe("interactive");
  });
});

// 输入区从上到下的固定顺序：提问卡 → 派发汇总 → 技能面板 / 语音 / 元素引用 → 附件 → 技能 tag → 输入壳。
// 汇总卡与 tag 行都放在输入区容器里（容器本身 flex-none 贴底），消息刷新不会把它们推走。
describe("ChatComposer 输入区顺序", () => {
  const TAGS_LABEL = "本会话已调用的技能与 MCP 服务";
  const imageAttachment = {
    id: "att-1",
    name: "shot.png",
    path: "/cache/shot.png",
    size: 1024,
    isImage: true,
  };

  it("技能 tag 行排在附件之后、输入壳之前，且与输入壳相邻", async () => {
    const wrapper = composer({ SkillUsageTags: false });
    const chat = useChatStore();
    chat.attachments = [imageAttachment];
    useSkillUsageStore().noteSkills(chat.sessionId, ["demo-skill"]);
    await wrapper.vm.$nextTick();

    const attachments = wrapper.get("[data-composer-attachments]").element;
    const tags = wrapper.get(`[aria-label="${TAGS_LABEL}"]`).element;
    const shell = wrapper.get("[data-composer-shell]").element;

    expect(tags.textContent).toContain("demo-skill");
    expect(
      attachments.compareDocumentPosition(tags) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(tags.compareDocumentPosition(shell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 中间不夹任何节点：tag 行与输入壳是相邻兄弟
    expect(tags.nextElementSibling).toBe(shell);
  });

  it("没有技能 tag 时不渲染 tag 行，附件与输入壳直接相邻", async () => {
    const wrapper = composer({ SkillUsageTags: false });
    const chat = useChatStore();
    chat.attachments = [imageAttachment];
    await wrapper.vm.$nextTick();

    expect(wrapper.find(`[aria-label="${TAGS_LABEL}"]`).exists()).toBe(false);
    const shell = wrapper.get("[data-composer-shell]").element;
    expect(shell.previousElementSibling).toBe(
      wrapper.get("[data-composer-attachments]").element,
    );
  });

  it("派发汇总卡挂在输入区顶部，排在附件区之前", async () => {
    const wrapper = composer({ DelegationSummary: false });
    const chat = useChatStore();
    const agents = useAgentsStore();
    agents.ensureSession(chat.sessionId);
    agents.applySnapshot({
      sessionId: chat.sessionId,
      agents: [
        {
          id: "agent-1",
          sessionId: chat.sessionId,
          parentId: null,
          name: "前端专家",
          task: "接入派发汇总卡",
          status: "running" as const,
          dependsOn: [],
          attempts: 1,
          maxAttempts: 1,
          log: [],
        },
      ],
      concurrency: { limit: 2, running: 1 },
    });
    chat.attachments = [imageAttachment];
    await wrapper.vm.$nextTick();

    const summary = wrapper.get("[data-delegation-summary]").element;
    const attachments = wrapper.get("[data-composer-attachments]").element;
    expect(
      summary.compareDocumentPosition(attachments) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
