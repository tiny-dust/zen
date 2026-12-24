import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import MessageBubble from "@/components/MessageBubble.vue";

import type { ChatMessage } from "@vela/shared";

vi.mock("@/stores/chat", () => ({
  useChatStore: () => ({
    runSummary: null,
    runStartedAt: null,
    statusText: "",
    input: "",
    messages: [] as ChatMessage[],
    elementMarks: [] as unknown[],
  }),
}));

const revealFile = vi.hoisted(() => vi.fn());

vi.mock("@/stores/right-panel", () => ({
  useRightPanelStore: () => ({
    revealFile,
  }),
}));

function mountMessage(message: ChatMessage, streaming = false, exportable = false) {
  return mount(MessageBubble, {
    props: { message, streaming, exportable },
    global: {
      stubs: {
        Reasoning: true,
        ReasoningTrigger: true,
        ReasoningContent: true,
        Response: true,
        Loader: true,
      },
    },
  });
}

describe("MessageBubble 终态与工具语义", () => {
  it("流式回复仅显示一行当前动作，不在正文展示思考段", () => {
    const wrapper = mountMessage({
      id: "multi-reasoning", role: "assistant", content: "", createdAt: 1,
      parts: [
        { type: "reasoning", text: "first", done: false },
        { type: "tool", toolCallId: "tool-1", toolName: "readFile", state: "ok" },
        { type: "reasoning", text: "second", done: false },
      ],
    }, true);
    expect(wrapper.findAllComponents({ name: "Reasoning" })).toHaveLength(0);
    expect(wrapper.findAll('[role="status"]')).toHaveLength(1);
  });
  it("assistant 取消终态显示文字状态", () => {
    const wrapper = mountMessage({
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: 1,
      meta: { run: { reason: "cancelled" } },
    });
    expect(wrapper.text()).toContain("已取消");
  });

  it("assistant 运行失败展示原因", () => {
    const wrapper = mountMessage({
      id: "a2",
      role: "assistant",
      content: "partial",
      createdAt: 1,
      meta: { run: { reason: "error", error: "上游超时" } },
    });
    expect(wrapper.text()).toContain("运行失败");
    expect(wrapper.text()).toContain("上游超时");
  });

  it("达到步骤上限可被看到", () => {
    const wrapper = mountMessage({
      id: "a3",
      role: "assistant",
      content: "",
      createdAt: 1,
      meta: { run: { reason: "max_steps", step: 30 } },
    });
    expect(wrapper.text()).toContain("已达到步骤上限");
  });

  it("system 默认中性，danger 才告警", () => {
    const neutral = mountMessage({
      id: "s1",
      role: "system",
      content: "上下文已压缩",
      createdAt: 1,
    });
    expect(neutral.text()).toContain("上下文已压缩");
    expect(neutral.find('[role="alert"]').exists()).toBe(false);

    const danger = mountMessage({
      id: "s2",
      role: "system",
      content: "供应商密钥无效",
      createdAt: 1,
      meta: { severity: "danger" },
    });
    expect(danger.find('[role="alert"]').exists()).toBe(true);
  });

  it("工具 part 仅保留在消息数据中，列表不展示工具细节", () => {
    const wrapper = mountMessage({
      id: "a4",
      role: "assistant",
      content: "",
      createdAt: 1,
      parts: [
        {
          type: "tool",
          toolCallId: "t1",
          toolName: "writeFile",
          state: "denied",
          args: { path: "src/a.ts", content: "x" },
          error: "用户拒绝了这次工具调用",
          summary: "已拒绝执行",
        },
        {
          type: "tool",
          toolCallId: "t2",
          toolName: "runTerminal",
          state: "cancelled",
          args: { command: "pnpm test" },
          error: "运行已取消，工具未完成",
        },
      ],
    });
    expect(wrapper.text()).not.toContain("写入文件");
    expect(wrapper.text()).not.toContain("执行终端");
    expect(wrapper.props("message").parts).toHaveLength(2);
  });

  it("运行中只用一行显示当前工具动作，正文保留而工具详情隐藏", () => {
    const wrapper = mountMessage({
      id: "live-tool", role: "assistant", content: "正在检查", createdAt: 1,
      parts: [
        { type: "text", text: "正在检查" },
        { type: "tool", toolCallId: "call-1", toolName: "readFile", state: "running", args: { path: "src/a.ts" } },
      ],
    }, true);
    expect(wrapper.findAll('[role="status"]')).toHaveLength(1);
    expect(wrapper.find('[role="status"]').text()).toContain("读取文件");
    expect(wrapper.find("response-stub").exists()).toBe(true);
    expect(wrapper.find(".stub-tools").exists()).toBe(false);
  });

  it("user 消息以 tag 展示页面元素，正文隐藏 $el token", () => {
    const wrapper = mountMessage({
      id: "u1",
      role: "user",
      content: "请点 $el:登录 提交",
      createdAt: 1,
      meta: {
        elementMarks: [
          {
            id: "be_1",
            label: "登录",
            token: "$el:登录",
            ref: {
              selector: "#login",
              selectorCandidates: ["#login"],
              tag: "button",
              id: "login",
              className: "btn",
              text: "登录",
              name: "",
              type: "submit",
              placeholder: "",
              ariaLabel: "登录按钮",
              role: "button",
              href: "",
              rect: { x: 0, y: 0, width: 80, height: 32 },
              pageUrl: "https://example.com/",
              pageTitle: "Example",
            },
          },
        ],
      },
    });
    expect(wrapper.text()).toContain("登录");
    expect(wrapper.text()).toContain("请点");
    expect(wrapper.text()).not.toContain("$el:");
    expect(wrapper.find("svg.tabler-icon").exists()).toBe(true);
  });

  it("正常 stop 只保留正文和操作，不展示完成状态及用量", () => {
    const wrapper = mountMessage({
      id: "a5",
      role: "assistant",
      content: "ok",
      createdAt: 1,
      meta: { run: { reason: "stop", step: 2, usage: { inputTokens: 1, outputTokens: 2 } } },
    });
    expect(wrapper.text()).not.toContain("已完成");
    expect(wrapper.text()).not.toContain("共 2 步");
    expect(wrapper.text()).not.toContain("输入 1 / 输出 2");
    expect(wrapper.text()).not.toContain("运行失败");
    expect(wrapper.text()).not.toContain("已取消");
    expect(wrapper.text()).not.toContain("已达到步骤上限");
  });

  it("仅已完成且可导出的助手回复显示图标按钮，点击上报导出事件", async () => {
    const completed: ChatMessage = {
      id: "a-export", role: "assistant", content: "完成", createdAt: 1,
      meta: { run: { reason: "stop" } },
    };
    const wrapper = mountMessage(completed, false, true);
    const exportButton = wrapper.get('button[aria-label="导出本轮"]');
    expect(exportButton.attributes("title")).toBe("导出本轮");
    expect(exportButton.find("svg").exists()).toBe(true);
    expect(exportButton.text()).toBe("");
    await exportButton.trigger("click");
    expect(wrapper.emitted("exportTurn")).toHaveLength(1);

    expect(mountMessage(completed).find('button[aria-label="导出本轮"]').exists()).toBe(false);
    expect(mountMessage(completed, true, true).find('button[aria-label="导出本轮"]').exists()).toBe(false);
    expect(mountMessage({ ...completed, meta: { run: { reason: "error" } } }, false, true)
      .find('button[aria-label="导出本轮"]').exists()).toBe(false);
    expect(mountMessage({ ...completed, role: "user" }, false, true)
      .find('button[aria-label="导出本轮"]').exists()).toBe(false);
  });

  it("contextCompact 走专用压缩卡，不走普通工具行", async () => {
    const wrapper = mountMessage({
      id: "c1",
      role: "tool",
      content: "",
      createdAt: 1,
      toolCallId: "tc1",
      meta: {
        toolName: "contextCompact",
        ok: true,
        state: "ok",
        summary: "上下文已压缩 · 已折叠 6 条更早消息",
        args: { compactedTurns: 6 },
        output: "【会话摘要 · 上下文已压缩】\n目标：\n修统计",
      },
    });
    expect(wrapper.text()).toContain("上下文已压缩");
    expect(wrapper.text()).toContain("已折叠 6 条更早消息");
    // 默认收起摘要全文
    expect(wrapper.text()).not.toContain("修统计");
    await wrapper.get("button").trigger("click");
    expect(wrapper.text()).toContain("修统计");
  });
});

describe("MessageBubble 文件引用", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (window as { vela?: unknown }).vela;
    revealFile.mockClear();
  });

  function mountUserWithAttachment() {
    return mountMessage({
      id: "u-att",
      role: "user",
      content: "看下这个文件",
      createdAt: 1,
      meta: { attachments: [{ name: "a.ts", path: "/tmp/upload/a.ts" }] },
    });
  }

  it("附件 chip 点击后在右侧面板打开", async () => {
    const wrapper = mountUserWithAttachment();
    await wrapper.get("button").trigger("click");
    expect(revealFile).toHaveBeenCalledWith("/tmp/upload/a.ts");
    wrapper.unmount();
  });

  it("附件 chip 右键弹出文件菜单", async () => {
    (window as { vela?: unknown }).vela = {
      shell: {
        openPath: vi.fn(),
        showInFolder: vi.fn(),
        platformInfo: vi.fn().mockResolvedValue({
          platform: "darwin",
          showInFolderLabel: "在 Finder 中显示",
          openFolderLabel: "打开文件夹",
        }),
      },
    };
    const wrapper = mountUserWithAttachment();
    await wrapper.get("[data-slot=tag]").trigger("contextmenu");
    await flushPromises();
    const items = [...document.body.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim());
    expect(items).toEqual(["打开文件", "在 Finder 中显示"]);
    wrapper.unmount();
  });

  it("已带附件的 $名称 token 从正文隐藏（附件行已呈现）", () => {
    const wrapper = mountMessage({
      id: "u-token",
      role: "user",
      content: "看下这个 $a.ts 谢谢",
      createdAt: 1,
      meta: { attachments: [{ name: "a.ts", path: "/tmp/upload/a.ts" }] },
    });
    expect(wrapper.text()).toContain("看下这个");
    expect(wrapper.text()).toContain("谢谢");
    expect(wrapper.text()).not.toContain("$a.ts");
    wrapper.unmount();
  });

  it("含空格/数字开头的附件名同样隐藏 token", () => {
    const wrapper = mountMessage({
      id: "u-token2",
      role: "user",
      content: "$2026 报告.docx",
      createdAt: 1,
      meta: { attachments: [{ name: "2026 报告.docx", path: "/tmp/upload/2026 报告.docx" }] },
    });
    // 正文 token 隐藏；附件 chip 行照常显示文件名
    expect(wrapper.text()).not.toContain("$");
    expect(wrapper.text()).toContain("2026 报告.docx");
    wrapper.unmount();
  });

  it("图片附件渲染缩略图（previewFile dataUrl），非图片附件保持 chip", async () => {
    const previewFile = vi.fn(async () => ({
      kind: "image",
      dataUrl: "data:image/png;base64,QUJD",
      size: 3,
    }));
    (window as { vela?: unknown }).vela = { workspace: { previewFile } };
    const wrapper = mountMessage({
      id: "u-img",
      role: "user",
      content: "看看这张 $shot.png 和这个文件",
      createdAt: 1,
      meta: {
        attachments: [
          { name: "shot.png", path: "/tmp/upload/shot.png" },
          { name: "a.ts", path: "/tmp/upload/a.ts" },
        ],
      },
    });
    await flushPromises();
    expect(previewFile).toHaveBeenCalledWith(undefined, "/tmp/upload/shot.png");
    // 图片与文本气泡分开，避免截图内容被裁成固定方块。
    const img = wrapper.find(".message-pictures .picture-open img");
    expect(wrapper.find(".message-user-body img[alt='shot.png']").exists()).toBe(false);
    expect(img.exists()).toBe(true);
    expect(wrapper.get(".picture-open").classes()).toContain("picture-pending");
    await img.trigger("load");
    expect(wrapper.get(".picture-open").classes()).not.toContain("picture-pending");
    expect(img.attributes("src")).toBe("data:image/png;base64,QUJD");
    // 图片走缩略图后正文里不再出现 $shot.png；非图片附件保持 chip
    expect(wrapper.text()).not.toContain("$shot.png");
    expect(wrapper.find("[data-slot=tag]").exists()).toBe(true);
    // 点击缩略图在右侧面板打开
    await img.trigger("click");
    expect(revealFile).toHaveBeenCalledWith("/tmp/upload/shot.png");
    wrapper.unmount();
  });

  it("只发图片时没有空气泡，图片解码失败后恢复附件入口", async () => {
    const previewFile = vi.fn(async () => ({ kind: "image", dataUrl: "data:image/png;base64,QUJD" }));
    (window as { vela?: unknown }).vela = { workspace: { previewFile } };
    const wrapper = mountMessage({
      id: "picture-only", role: "user", createdAt: 1, content: "$shot.png",
      meta: { attachments: [{ name: "shot.png", path: "/tmp/upload/shot.png" }] },
    });
    await flushPromises();
    expect(wrapper.find(".message-user-body").exists()).toBe(false);
    await wrapper.get(".message-pictures img").trigger("error");
    expect(wrapper.text()).toContain("shot.png");
    wrapper.unmount();
  });

  it("缩略图加载失败回退文件 chip（附件信息不丢）", async () => {
    const previewFile = vi.fn(async () => ({ kind: "unsupported", size: 9 }));
    (window as { vela?: unknown }).vela = { workspace: { previewFile } };
    const wrapper = mountMessage({
      id: "u-img2",
      role: "user",
      content: "看图 $shot.png",
      createdAt: 1,
      meta: { attachments: [{ name: "shot.png", path: "/tmp/upload/shot.png" }] },
    });
    await flushPromises();
    expect(wrapper.find("img.max-h-40").exists()).toBe(false);
    expect(wrapper.find("[data-slot=tag]").exists()).toBe(true);
    wrapper.unmount();
  });
});

describe("MessageBubble 正文展示", () => {
  it("助手正文连续展示，不重复头像、角色和模型标题", () => {
    const wrapper = mountMessage({
      id: "plain-assistant", role: "assistant", content: "检查完成", createdAt: 1,
      meta: { model: "Reasoner" }, parts: [{ type: "text", text: "检查完成" }],
    });
    expect(wrapper.find("img").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Vela");
    expect(wrapper.text()).not.toContain("Reasoner");
    wrapper.unmount();
  });

  it("meta 带 phase/model 时仍只显示正文", () => {
    const wrapper = mountMessage({
      id: "phase-plan",
      role: "assistant",
      content: "计划正文",
      createdAt: 1,
      meta: { phase: "plan", model: "Planner" },
      parts: [{ type: "text", text: "计划正文" }],
    });
    expect(wrapper.text()).not.toContain("P · 计划");
    expect(wrapper.text()).not.toContain("Planner");
    wrapper.unmount();
  });

  it("旧消息没有阶段记录时不补标签", () => {
    const wrapper = mountMessage({
      id: "legacy",
      role: "assistant",
      content: "旧回复",
      createdAt: 1,
      parts: [{ type: "text", text: "旧回复" }],
    });
    expect(wrapper.text()).not.toContain("P · 计划");
    expect(wrapper.text()).not.toContain("A · 执行");
    wrapper.unmount();
  });
});

it("历史用户消息还原应用、网页和文件引用，不暴露内部标识", () => {
  const wrapper = mountMessage({
    id: "mention", role: "user", createdAt: 1,
    content: "比较 [@Figma](computer-use:com.figma.Desktop) 和 [@首页](browser-tab:tab-1 https://example.com/) $index.ts",
  });
  expect(wrapper.text()).toContain("Figma");
  expect(wrapper.text()).toContain("首页");
  expect(wrapper.text()).toContain("index.ts");
  expect(wrapper.text()).not.toContain("computer-use:");
  expect(wrapper.text()).not.toContain("https://");
  wrapper.unmount();
});
