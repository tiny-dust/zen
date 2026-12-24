// 复现/回归：会话输入框 Enter 键与点击发送都无反应。
// 挂载真实 ChatComposer（含 ComposerEditor），走「输入 → Enter / 点击」完整绑定链路，
// 断言 agent.run 被调起。store 层测试（chat-send 等）只覆盖 send() 本身，覆盖不到
// update:modelValue → input 同步、keydown 拦截、发送按钮 disabled 这段 UI 绑定。
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, getActivePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ChatComposer from "@/components/chat/ChatComposer.vue";
import { hasOpenOverlayLayer } from "@/composables/useBrowserOverlayAutoGuard";
import { setAppLocale } from "@/locales";
import { useAgentStore } from "@/stores/agent";
import { useBrowserStore } from "@/stores/browser";
import { useChatStore } from "@/stores/chat";
import { useModelsStore } from "@/stores/models";
import { useSkillUsageStore } from "@/stores/skill-usage";
import { useWorkspaceStore } from "@/stores/workspace";

import type { ProviderSummary } from "@vela/shared";

const agentRun = vi.fn();
const chatgptStatus = vi.fn();

function stubVela() {
  vi.stubGlobal("vela", {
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
  stubVela();
  const models = useModelsStore();
  models.selection = { providerId: "p1", modelId: "m1" };
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  const pinia = getActivePinia();
  if (pinia) disposePinia(pinia);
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
  it("起始提示只填入草稿，输入后保留布局并禁止覆盖", async () => {
    const wrapper = composer();
    const [first, second] = wrapper.findAll(".chat-starters button");
    await first!.trigger("click");
    expect(useChatStore().input).toBe(first!.attributes("title"));
    expect(wrapper.get(".chat-starters").classes()).toContain("invisible");
    await second!.trigger("click");
    expect(useChatStore().input).toBe(first!.attributes("title"));
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("加号菜单提供真实的文件、引用、技能与工具入口", async () => {
    const wrapper = composer();
    const plus = wrapper.get('button[aria-label="添加文件和更多"]');
    expect(plus.attributes("aria-haspopup")).toBe("menu");
    await plus.trigger("keydown", { key: "ArrowDown" });
    await flushPromises();
    const menu = document.body.querySelector('[data-testid="composer-add-menu"]');
    expect(menu?.textContent).toContain("添加照片和文件");
    expect(menu?.textContent).toContain("引用工作区文件");
    expect(menu?.textContent).toContain("技能与指令");
    expect(menu?.textContent).toContain("MCP 工具");
  });

  it("从加号菜单引用文件保留草稿与原插入位置，打开真实引用列表", async () => {
    Object.assign(window.vela!.workspace, { listFiles: vi.fn().mockResolvedValue([{ name: "notes.ts", path: "notes.ts", isDir: false }]) });
    const wrapper = composer();
    type(wrapper, "before after");
    const editor = wrapper.get(".composer-editor").element;
    (editor as HTMLElement).focus();
    const range = document.createRange();
    range.setStart(editor.firstChild!, 7);
    range.collapse(true);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    await wrapper.get('button[aria-label="添加文件和更多"]').trigger("keydown", { key: "ArrowDown" });
    await flushPromises();
    const action = document.body.querySelector<HTMLElement>('[data-composer-action="reference"]');
    expect(action).not.toBeNull();
    action?.click();
    await flushPromises();
    await vi.waitFor(() => expect(useChatStore().input).toBe("before @after"));
    expect(wrapper.find('[role="listbox"]').exists()).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(editor));
    const file = wrapper.findAll('[role="option"]').find(item => item.text().includes("notes.ts"));
    expect(file).toBeTruthy();
    await file?.trigger("click");
    await flushPromises();
    expect(useChatStore().input).toBe("before $notes.ts after");
    expect(agentRun).not.toHaveBeenCalled();
  });

  it.each([
    { action: "skill", prefix: "/", suffix: "skill:coder", label: "coder", inserted: "/skill:coder " },
    { action: "mcp", prefix: "#", suffix: "mcp:fs.read", label: "read", inserted: "#mcp:fs.read " },
  ])("$action menu retains a token-looking suffix while opening and choosing a real item", async ({ action, prefix, suffix, label, inserted }) => {
    const agent = useAgentStore();
    agent.skills = [{ id: "coder", name: "coder", description: "Code skill", dir: "/skills/coder", source: "user", removable: false, disabled: false }];
    agent.mcpStatuses = [{ config: { id: "fs", name: "fs", transport: "http", url: "https://example.invalid/mcp", enabled: true }, state: "running", tools: [{ serverId: "fs", name: "read", description: "Read files", inputSchema: { type: "object" } }] }];
    const wrapper = composer();
    type(wrapper, `before ${suffix}`);
    const editor = wrapper.get(".composer-editor").element;
    (editor as HTMLElement).focus();
    const range = document.createRange(); range.setStart(editor.firstChild!, 7); range.collapse(true);
    window.getSelection()?.removeAllRanges(); window.getSelection()?.addRange(range);
    await wrapper.get('button[aria-label="添加文件和更多"]').trigger("keydown", { key: "ArrowDown" });
    await flushPromises();
    document.body.querySelector<HTMLElement>(`[data-composer-action="${action}"]`)?.click();
    await flushPromises();
    await vi.waitFor(() => expect(useChatStore().input).toBe(`before ${prefix}${suffix}`));
    expect(wrapper.find('[role="listbox"]').exists()).toBe(true);
    const item = wrapper.findAll('[role="option"]').find(option => option.text().includes(label));
    expect(item).toBeTruthy(); await item?.trigger("click"); await flushPromises();
    expect(useChatStore().input).toBe(`before ${inserted}${suffix}`);
  });

  it("文件菜单调用原生文件选择通道而不是直接发送", async () => {
    const wrapper = composer();
    const picker = vi.spyOn(wrapper.get('input[type="file"]').element as HTMLInputElement, "click");
    await wrapper.get('button[aria-label="添加文件和更多"]').trigger("keydown", { key: "ArrowDown" });
    await flushPromises();
    document.body.querySelector<HTMLElement>('[data-composer-action="file"]')?.click();
    await flushPromises();
    await vi.waitFor(() => expect(picker).toHaveBeenCalledOnce());
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("上传文件保留正文，发送时仍携带附件元数据", async () => {
    Object.assign(window.vela!, { pathForFile: () => "/work/notes.txt" });
    const wrapper = composer();
    type(wrapper, "review this");
    const input = wrapper.get('input[type="file"]');
    Object.defineProperty(input.element, "files", { configurable: true, value: [new File(["notes"], "notes.txt", { type: "text/plain" })] });
    await input.trigger("change");
    await flushPromises();
    expect(useChatStore().input).toBe("review this");
    expect(wrapper.get(".composer-editor").text()).toBe("review this");
    expect(wrapper.get("[data-composer-attachments]").text()).toContain("notes.txt");
    await wrapper.get('button[aria-label="发送"]').trigger("click");
    await flushPromises();
    expect(agentRun.mock.calls[0]?.[0]).toMatchObject({ userMessage: "review this", attachments: [{ name: "notes.txt", path: "/work/notes.txt" }] });
  });

  it("附件放在统一输入面中，编辑器和发送保留在同一表单", async () => {
    const wrapper = composer();
    useChatStore().attachments = [{ id: "one", name: "notes.txt", path: "/work/notes.txt", size: 10, isImage: false }];
    await wrapper.vm.$nextTick();
    const shell = wrapper.get("[data-composer-shell]");
    expect(shell.find("[data-composer-attachments]").exists()).toBe(true);
    expect(shell.find(".composer-editor").exists()).toBe(true);
    expect(shell.find('button[aria-label="发送"]').exists()).toBe(true);
  });

  it("运行时有草稿可点击加入队列，同时保留停止按钮", async () => {
    const wrapper = composer();
    const chat = useChatStore();
    chat.sessionId = "running-session";
    chat.status = "thinking";
    type(wrapper, "下一项工作");
    await wrapper.vm.$nextTick();
    expect(wrapper.find('button[aria-label="停止"]').exists()).toBe(true);
    await wrapper.get('button[aria-label="加入队列"]').trigger("click");
    expect(chat.queuedMessages).toHaveLength(1);
    expect(chat.queuedMessages[0]?.text).toBe("下一项工作");
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("输入区仅保留附件、模型与发送，不再展示任务配置入口", () => {
    const wrapper = composer();
    expect(wrapper.find("model-picker-stub").exists()).toBe(true);
    expect(wrapper.get('button[aria-label="添加文件和更多"]')).toBeTruthy();
    expect(wrapper.get('button[aria-label="发送"]')).toBeTruthy();
    expect(wrapper.find('button[aria-controls="composer-advanced-options"]').exists()).toBe(false);
    expect(wrapper.find("session-mode-picker-stub").exists()).toBe(false);
    expect(wrapper.find("goal-chip-stub").exists()).toBe(false);
    expect(wrapper.find('button[aria-label="工作流"]').exists()).toBe(false);
    expect(wrapper.find('button[aria-label="专家模式"]').exists()).toBe(false);
    expect(wrapper.find('button[aria-label="生成图片"]').exists()).toBe(false);
    expect(wrapper.find('button[aria-label^="会话底座"]').exists()).toBe(false);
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

    expect(wrapper.findAll("effort-slider-stub")).toHaveLength(1);
    models.selection = { providerId: "p1", modelId: "m2" };
    await wrapper.vm.$nextTick();
    expect(wrapper.find("effort-slider-stub").exists()).toBe(false);
  });

  it("窄底栏保留模型入口，工具栏保持单行", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const wrapper = composer();
    expect(wrapper.get("model-picker-stub").attributes("compact")).toBe("true");
    const bar = wrapper.get("[data-composer-bar]");
    expect(bar.classes()).toEqual(expect.arrayContaining(["flex", "flex-nowrap"]));
    expect(bar.classes()).not.toContain("flex-wrap");
    expect(wrapper.find('button[aria-label="专家模式"]').exists()).toBe(false);
  });

  it("底栏中的模型菜单打开时不被工具栏裁剪", async () => {
    const provider: ProviderSummary = {
      id: "p1", name: "Test", protocol: "openai-chat", baseUrl: "", enabled: true,
      hasApiKey: false, apiKeyMask: "", createdAt: 1, updatedAt: 1,
      models: [{ id: "m1", name: "Reasoner", enabled: true }],
    };
    useModelsStore().providers = [provider];
    Object.assign(window.vela!.models, {
      list: vi.fn().mockResolvedValue([provider]),
      selection: vi.fn().mockResolvedValue({ providerId: "p1", modelId: "m1" }),
    });
    const wrapper = composer({ ModelPicker: false });
    await wrapper.get('[data-composer-bar] button[aria-label="模型：Reasoner"]').trigger("click");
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

  it("文件与技能 chip 编辑后按源文本发送", async () => {
    const wrapper = composer();
    type(wrapper, "查看 $src/App.vue 并用 /skill:coder 检查");
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".composer-token-file .zen-tag__label").text()).toBe("App.vue");
    expect(wrapper.get(".composer-token-skill .composer-token-name").text()).toBe("coder");
    await wrapper.get('button[aria-label="发送"]').trigger("click");
    expect(agentRun).toHaveBeenCalledWith(expect.objectContaining({
      userMessage: "查看 $src/App.vue 并用 /skill:coder 检查",
    }));
  });

  it("/context 打开上下文对话框，Escape 返回输入框，不发送消息", async () => {
    const wrapper = composer({ ContextUsagePicker: false });
    const editor = wrapper.get(".composer-editor").element as HTMLElement;
    editor.tabIndex = 0;
    editor.focus();
    type(wrapper, "/context");
    await wrapper.get(".composer-editor").trigger("keydown", { key: "Enter" });
    await flushPromises();
    const dialog = document.querySelector('[role="dialog"][data-state="open"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("本轮上下文");
    expect(agentRun).not.toHaveBeenCalled();
    dialog?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(editor));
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

  it("底部权限切换使用全局设置，不改写草稿或触发发送", async () => {
    const wrapper = composer({ PermissionPicker: false });
    const store = useAgentStore();
    store.settings.permissionMode = "full";
    const update = vi.spyOn(store, "updateSettings").mockImplementation(async partial => {
      store.settings = { ...store.settings, ...partial };
    });
    type(wrapper, "保留中文草稿 @src/App.vue");
    await flushPromises();
    const picker = wrapper.get('[data-composer-bar] [data-testid="composer-permission-picker"]');
    expect(picker.attributes("aria-label")).toContain("完全访问权限");
    await picker.trigger("keydown", { key: "Enter" });
    await flushPromises();
    const choice = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
      .find(item => item.textContent?.includes("智能权限"));
    expect(choice).toBeTruthy();
    choice?.click();
    await flushPromises();
    expect(update).toHaveBeenCalledExactlyOnceWith({ permissionMode: "smart" });
    expect(wrapper.get(".composer-editor").element.textContent).toBe("保留中文草稿 @src/App.vue");
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("工具栏不展示底座和账号；底部提供权限入口", async () => {
    const wrapper = composer();
    await flushPromises();

    expect(wrapper.find('button[aria-label^="底座："]').exists()).toBe(false);
    // 权限选择位于输入框底栏，命令仍复用同一实例
    expect(wrapper.findAll("permission-picker-stub")).toHaveLength(1);
    expect(wrapper.find("[data-composer-bar] permission-picker-stub").exists()).toBe(true);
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
// 由用户自己回车/点发送。指令字面量与 store/main 判定同源（@vela/shared PLAN_APPROVAL_MESSAGE）。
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

// 输入区顺序：提问卡 → 技能面板 / 语音 → 技能 tag → 输入面（引用 / 附件 / 正文）。
// tag 行放在输入区容器里（容器本身 flex-none 贴底），消息刷新不会把它推走。
describe("ChatComposer 输入区顺序", () => {
  const TAGS_LABEL = "本会话已调用的技能与 MCP 服务";
  const imageAttachment = {
    id: "att-1",
    name: "shot.png",
    path: "/cache/shot.png",
    size: 1024,
    isImage: true,
  };

  it("技能 tag 保持在输入面之前，附件在输入面中且先于正文", async () => {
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
      tags.compareDocumentPosition(attachments) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(tags.compareDocumentPosition(shell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tags.nextElementSibling).toBe(shell);
    expect(shell.contains(attachments)).toBe(true);
    expect(attachments.compareDocumentPosition(wrapper.get(".composer-editor").element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("没有技能 tag 时不渲染 tag 行，附件仍包含在输入面中", async () => {
    const wrapper = composer({ SkillUsageTags: false });
    const chat = useChatStore();
    chat.attachments = [imageAttachment];
    await wrapper.vm.$nextTick();

    expect(wrapper.find(`[aria-label="${TAGS_LABEL}"]`).exists()).toBe(false);
    const shell = wrapper.get("[data-composer-shell]").element;
    expect(shell.contains(wrapper.get("[data-composer-attachments]").element)).toBe(true);
  });
});

describe("ChatComposer 听写", () => {
  const mic = '[aria-label="语音输入"]';
  const finish = '[aria-label="结束并转写"]';
  const abort = '[aria-label="取消语音输入"]';

  function setupVoice() {
    const voice = {
      start: vi.fn(async () => ({ ok: true })),
      stop: vi.fn(async () => ({ ok: true, text: "转写内容" })),
      cancel: vi.fn().mockResolvedValue(undefined),
      openSettings: vi.fn().mockResolvedValue(undefined),
      onPartial: vi.fn((_fn: (text: string) => void) => vi.fn()),
      onLevel: vi.fn((_fn: (level: number) => void) => vi.fn()),
      onEnded: vi.fn((_fn: () => void) => vi.fn()),
    };
    Object.assign(window.vela!.voice, voice);
    return voice;
  }

  it("听写只传当前会话的工作区名称，不传路径和草稿", async () => {
    const voice = setupVoice();
    const wrapper = composer();
    useWorkspaceStore().groups = [{
      id: "project", name: "Vela Desk", kind: "workspace", path: "/private/demo", sessions: [],
      pinned: false, archived: false, createdAt: 1,
    }];
    useChatStore().sessionWorkspaceId = "project";
    type(wrapper, "草稿");
    await wrapper.get(mic).trigger("click");
    await flushPromises();
    expect(voice.start).toHaveBeenCalledWith("zh-CN", "Vela Desk");
    await wrapper.get(abort).trigger("click");
    wrapper.unmount();
  });

  it("实时字幕不会写进草稿，点确认才转写，保留已有输入并可继续编辑", async () => {
    const voice = setupVoice();
    let resolve!: (value: { ok: boolean; text: string }) => void;
    voice.stop.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const wrapper = composer();
    type(wrapper, "已有");
    await wrapper.get(mic).trigger("click");
    await flushPromises();
    expect(voice.start).toHaveBeenCalledWith("zh-CN");
    voice.onPartial.mock.calls[0]![0]("部分内容");
    voice.onLevel.mock.calls[0]![0](0.5);
    await flushPromises();
    expect(wrapper.text()).toContain("部分内容");
    expect(useChatStore().input).toBe("已有");
    await wrapper.get(".composer-editor").trigger("keydown", { key: "Enter" });
    await wrapper.get(finish).trigger("click");
    expect(wrapper.text()).toContain("转写中");
    resolve({ ok: true, text: "转写内容" });
    await flushPromises();
    expect(useChatStore().input).toBe("已有转写内容");
    expect(voice.onPartial.mock.results[0]!.value).toHaveBeenCalledOnce();
    type(wrapper, "已有转写内容，补充");
    expect(useChatStore().input).toBe("已有转写内容，补充");
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("准备期间 Esc 立即取消，迟到的启动成功也不会复活录音", async () => {
    const voice = setupVoice();
    let resolve!: (value: { ok: boolean }) => void;
    voice.start.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const wrapper = composer();
    await wrapper.get(mic).trigger("click");
    expect(wrapper.find('[data-voice-phase="starting"]').exists()).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    resolve({ ok: true });
    await flushPromises();
    expect(voice.cancel).toHaveBeenCalledOnce();
    expect(voice.stop).not.toHaveBeenCalled();
    expect(wrapper.find(mic).exists()).toBe(true);
    expect(wrapper.find(abort).exists()).toBe(false);
  });

  it("语音识别授权失败提供专用设置入口，重试后可取消", async () => {
    const voice = setupVoice();
    const denied = { ok: false, error: "SPEECH_DENIED" };
    voice.start.mockResolvedValueOnce(denied);
    const wrapper = composer();
    await wrapper.get(mic).trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("隐私与安全性 → 语音识别");
    await wrapper.get('[role="alert"] button').trigger("click");
    expect(voice.openSettings).toHaveBeenCalledWith("speech");
    await wrapper.get(mic).trigger("click");
    await flushPromises();
    await wrapper.get(abort).trigger("click");
    expect(voice.cancel).toHaveBeenCalledOnce();
    expect(voice.stop).not.toHaveBeenCalled();
  });

  it("自动收尾时切换会话不会将延迟返回的文字写入新草稿", async () => {
    const voice = setupVoice();
    let resolve!: (value: { ok: boolean; text: string }) => void;
    voice.stop.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const wrapper = composer();
    await wrapper.get(mic).trigger("click");
    await flushPromises();
    voice.onEnded.mock.calls[0]![0]();
    useChatStore().sessionId = "another-session";
    resolve({ ok: true, text: "上一条录音" });
    await flushPromises();
    expect(voice.cancel).toHaveBeenCalledOnce();
    expect(useChatStore().input).toBe("");
    expect(wrapper.find(abort).exists()).toBe(false);
  });
});

describe("桌面引用", () => {
  it("应用搜索、图标标签和发送正文使用相同的应用标识，只发送选中的引用", async () => {
    const external = vi.fn();
    Object.assign(window.vela!, { shell: {
      defaultBrowserTabs: external,
      mentionApps: async () => [{ name: "Figma", id: "com.figma.Desktop", icon: "data:image/png;base64,AA==" }],
    } });
    const wrapper = composer();
    const editor = wrapper.get(".composer-editor");
    type(wrapper, "@fig");
    await flushPromises();
    const picker = wrapper.get('[role="tablist"]');
    expect(picker.findAll('[role="tab"]').map(tab => tab.text())).toEqual([
      "文件", "应用", "文件夹", "内置浏览器", "默认浏览器", "智能体", "项目",
    ]);
    expect(picker.get('[aria-selected="true"]').text()).toBe("应用");
    expect(wrapper.get('[role="option"]').text()).toContain("computer-use");
    expect(editor.attributes("aria-controls")).toBe(wrapper.get('[role="listbox"]').attributes("id"));
    expect(editor.attributes("aria-activedescendant")).toBe(wrapper.get('[role="option"]').attributes("id"));
    await editor.trigger("keydown", { key: "Enter", isComposing: true });
    expect(useChatStore().input).toBe("@fig");
    expect(wrapper.find('[role="listbox"]').exists()).toBe(true);
    await editor.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(editor.attributes("aria-activedescendant")).toBeUndefined();
    expect(wrapper.get(".composer-token-reference img").attributes("src")).toContain("data:image/png");
    expect(wrapper.get(".composer-token-reference").attributes("aria-label")).toBe("Figma");
    const token = "[@Figma](computer-use:com.figma.Desktop)";
    expect(editor.element.textContent?.trim()).toBe(token);
    expect(useChatStore().input.trim()).toBe(token);
    if (!useAgentStore().settings.cuaEnabled) expect(wrapper.text()).toContain("操作应用需开启桌面控制");
    expect(external).not.toHaveBeenCalled();
    expect(agentRun).not.toHaveBeenCalled();
    await editor.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(agentRun.mock.calls[0]?.[0]).toMatchObject({ userMessage: token });
  });
});
