import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useComposerTriggers } from "@/composables/useComposerTriggers";
import { useAgentStore } from "@/stores/agent";

import type { McpServerStatus } from "@vela/shared";

let pinia: ReturnType<typeof createPinia>;
let value: string;
let caretAt: number;
let setValue: (next: string) => void;
let setCaret: (offset: number) => void;
let focus: () => void;
let listFiles: ReturnType<typeof vi.fn>;
let triggers: ReturnType<typeof useComposerTriggers>;

/** 模拟在光标处输入文本后触发补全检测 */
function type(text: string): void {
  value = value.slice(0, caretAt) + text + value.slice(caretAt);
  caretAt += text.length;
  triggers.evaluate();
}

function statusOf(
  config: McpServerStatus["config"],
  patch: Partial<Omit<McpServerStatus, "config">> = {},
): McpServerStatus {
  return { config, state: "stopped", tools: [], ...patch };
}

const mobbinStatus: McpServerStatus = statusOf(
  { id: "srv-1", name: "mobbin", transport: "http", url: "https://mcp.example.com", enabled: true },
  {
    state: "running",
    tools: [
      {
        serverId: "srv-1",
        name: "search_apps",
        description: "搜索应用",
        inputSchema: { type: "object" },
      },
      {
        serverId: "srv-1",
        name: "get_screenshots",
        description: "",
        inputSchema: { type: "object" },
      },
    ],
  },
);

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  value = "";
  caretAt = 0;
  setValue = vi.fn((next: string) => {
    value = next;
  });
  setCaret = vi.fn((offset: number) => {
    caretAt = offset;
  });
  focus = vi.fn();
  listFiles = vi.fn().mockResolvedValue([]);
  vi.stubGlobal("vela", {
    agent: { listSkills: vi.fn().mockResolvedValue([]) },
    mcp: { list: vi.fn().mockResolvedValue([]) },
    workspace: { listFiles, list: vi.fn().mockResolvedValue([]), readDir: vi.fn().mockResolvedValue([]) },
  });
  triggers = useComposerTriggers({
    caret: () => caretAt,
    value: () => value,
    setValue,
    setCaret,
    focus,
  });
});

afterEach(() => {
  disposePinia(pinia);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("useComposerTriggers / 本地斜杠命令", () => {
  /** 干净环境重建实例，便于注入 onCommand */
  function makeTriggers(onCommand = vi.fn()) {
    value = "";
    caretAt = 0;
    const instance = useComposerTriggers({
      caret: () => caretAt,
      value: () => value,
      setValue,
      setCaret,
      focus,
      onCommand,
    });
    return { instance, onCommand };
  }

  function typeIn(instance: ReturnType<typeof useComposerTriggers>, text: string) {
    value = value.slice(0, caretAt) + text + value.slice(caretAt);
    caretAt += text.length;
    instance.evaluate();
  }

  function press(instance: ReturnType<typeof useComposerTriggers>, key: string) {
    return instance.onKeydown({ key, preventDefault: vi.fn() } as unknown as KeyboardEvent);
  }

  it("裸 / 同时列出技能与本地命令（技能不再被命令挤掉）", () => {
    const { instance } = makeTriggers();
    typeIn(instance, "/");
    expect(instance.kind.value).toBe("command");
    const icons = instance.items.value.map((item) => item.icon);
    expect(icons).toContain("skill");
    expect(icons).toContain("command");
  });

  it("输入 /cle 只留 clear 命令，Enter 执行且不插入正文", () => {
    const { instance, onCommand } = makeTriggers();
    typeIn(instance, "/cle");
    expect(instance.items.value.map((item) => item.commandId)).toContain("clear");
    expect(press(instance, "Enter")).toBe(true);
    expect(onCommand).toHaveBeenCalledWith("clear");
    expect(value).toBe("");
    expect(instance.open.value).toBe(false);
  });

  it("Tab 只把命令补全成 /名字 ，不执行", () => {
    const { instance, onCommand } = makeTriggers();
    typeIn(instance, "/cle");
    expect(press(instance, "Tab")).toBe(true);
    expect(onCommand).not.toHaveBeenCalled();
    expect(value).toBe("/clear ");
  });

  it("未知命令 Enter 不发消息，只收起弹层", () => {
    const { instance } = makeTriggers();
    typeIn(instance, "/zzz");
    expect(instance.items.value).toHaveLength(0);
    expect(press(instance, "Enter")).toBe(true);
    expect(instance.open.value).toBe(false);
    expect(value).toBe("/zzz");
  });

  it("@ 文件触发仍不受命令影响", async () => {
    const { instance } = makeTriggers();
    typeIn(instance, "@");
    expect(instance.kind.value).toBe("file");
    await vi.waitFor(() => {
      expect(listFiles).toHaveBeenCalled();
    });
  });
});

describe("useComposerTriggers # MCP 工具菜单", () => {
  it("裸 # 触发：空输入打下 # 后打开 mcp 菜单", () => {
    type("#");
    expect(triggers.open.value).toBe(true);
    expect(triggers.kind.value).toBe("mcp");
  });

  it("菜单只列 running 服务的工具，insert 为完整 #mcp:服务.工具 token", () => {
    const broken = statusOf(
      { id: "srv-2", name: "broken", transport: "stdio", command: "b", args: [], enabled: true },
      {
        state: "error",
        error: "spawn ENOENT",
        tools: [{ serverId: "srv-2", name: "boom", description: "", inputSchema: { type: "object" } }],
      },
    );
    useAgentStore().mcpStatuses = [mobbinStatus, broken];

    type("#");
    expect(triggers.kind.value).toBe("mcp");
    const inserts = triggers.items.value.map((item) => item.insert);
    expect(inserts).toHaveLength(2);
    expect(inserts).toContain("#mcp:mobbin.search_apps ");
    expect(inserts).toContain("#mcp:mobbin.get_screenshots ");
    expect(triggers.items.value.every((item) => item.serverName === "mobbin")).toBe(true);
  });

  it("输入 #sea 后按模糊打分过滤命中 search_apps", () => {
    useAgentStore().mcpStatuses = [mobbinStatus];

    type("#sea");
    expect(triggers.kind.value).toBe("mcp");
    expect(triggers.items.value.map((item) => item.label)).toEqual(["search_apps"]);
  });

  it("apply 插入带尾随空格的 token 并收起菜单", () => {
    useAgentStore().mcpStatuses = [mobbinStatus];

    type("#sea");
    expect(triggers.apply(triggers.activeItem.value)).toBe(true);
    expect(setValue).toHaveBeenCalledWith("#mcp:mobbin.search_apps ");
    expect(value).toBe("#mcp:mobbin.search_apps ");
    expect(caretAt).toBe("#mcp:mobbin.search_apps ".length);
    expect(triggers.open.value).toBe(false);
    expect(focus).toHaveBeenCalled();
  });

  it("完整 #mcp: token 光标紧跟其后时守卫生效不再唤起", () => {
    value = "#mcp:mobbin.search_apps";
    caretAt = value.length;

    triggers.evaluate();
    expect(triggers.open.value).toBe(false);
  });

  it("@ 文件触发不受影响", async () => {
    type("@");
    expect(triggers.open.value).toBe(true);
    expect(triggers.kind.value).toBe("file");
    await vi.waitFor(() => {
      expect(listFiles).toHaveBeenCalled();
    });
  });
});

describe("useComposerTriggers @ 菜单分类", () => {
  /** 覆盖 zen 上的 workspace / experts 桩：分类计数要真实数据 */
  function stubZen(patch: Record<string, unknown>) {
    Object.assign(window.vela as unknown as Record<string, unknown>, patch);
  }

  function press(key: string) {
    return triggers.onKeydown({ key, preventDefault: vi.fn() } as unknown as KeyboardEvent);
  }

  it("@ 菜单按真实数据出三类计数，默认停在文件分类", async () => {
    listFiles.mockResolvedValue([
      { name: "a.ts", path: "src/a.ts", isDir: false },
      { name: "src", path: "src", isDir: true },
    ]);
    stubZen({
      workspace: {
        listFiles,
        list: vi.fn().mockResolvedValue([
          {
            id: "w1",
            name: "zen",
            kind: "workspace",
            path: "/repo/zen",
            archived: false,
            pinned: false,
            sessions: [],
          },
        ]),
        readDir: vi.fn().mockResolvedValue([]),
      },
      experts: {
        list: vi.fn().mockResolvedValue([
          { id: "e1", name: "前端专家", scope: "界面与交互", instructions: "", enabled: true },
          { id: "e2", name: "测试专家", scope: "独立验收", instructions: "", enabled: true },
          { id: "e3", name: "停用专家", scope: "不列出来", instructions: "", enabled: false },
        ]),
      },
    });

    type("@");
    expect(triggers.category.value).toBe("file");
    await vi.waitFor(() => {
      expect(triggers.categories.value).toEqual([
        { id: "agent", count: 2 },
        { id: "file", count: 2 },
        { id: "project", count: 1 },
      ]);
    });
  });

  it("左右键切换分类，智能体项 Enter 插入 @名称 引用", async () => {
    stubZen({
      experts: {
        list: vi.fn().mockResolvedValue([
          { id: "e1", name: "前端专家", scope: "界面与交互", instructions: "", enabled: true },
        ]),
      },
    });

    type("@");
    expect(press("ArrowLeft")).toBe(true);
    expect(triggers.category.value).toBe("agent");
    await vi.waitFor(() => {
      expect(triggers.items.value.map((item) => item.label)).toEqual(["前端专家"]);
    });

    expect(press("Enter")).toBe(true);
    expect(value).toBe("@前端专家 ");
    expect(triggers.open.value).toBe(false);

    // 分类顺序固定为 智能体 → 文件 → 项目，左右键循环
    type("@");
    expect(press("ArrowRight")).toBe(true);
    expect(triggers.category.value).toBe("project");
    expect(press("ArrowRight")).toBe(true);
    expect(triggers.category.value).toBe("agent");
    expect(press("ArrowLeft")).toBe(true);
    expect(triggers.category.value).toBe("project");
  });

  it("只有真实目录项才提示 Tab 打开文件夹，Tab 进入该目录", async () => {
    const readDir = vi.fn().mockResolvedValue([{ name: "index.ts", isDir: false }]);
    listFiles.mockResolvedValue([
      { name: "src", path: "src", isDir: true },
      { name: "a.ts", path: "src/a.ts", isDir: false },
    ]);
    stubZen({ workspace: { listFiles, list: vi.fn().mockResolvedValue([]), readDir } });

    type("@");
    await vi.waitFor(() => {
      expect(triggers.items.value).toHaveLength(2);
    });
    expect(triggers.activeItem.value?.icon).toBe("dir");
    expect(triggers.activeIsDir.value).toBe(true);

    expect(press("Tab")).toBe(true);
    await vi.waitFor(() => {
      expect(triggers.browsePath.value).toBe("src");
    });
    expect(readDir).toHaveBeenCalledWith(undefined, "src");
    // 钻进目录后首条是「上一级」，它不是目录本身，不再提示 Tab
    expect(triggers.items.value[0]?.up).toBe(true);
    expect(triggers.items.value.map((item) => item.label)).toContain("index.ts");
    expect(triggers.activeIsDir.value).toBe(false);
  });
});

describe("desktop context picker", () => {
  it("opens on files, searches by name, and keeps an explicitly chosen tab", async () => {
    const external = vi.fn();
    const refreshTabs = vi.fn();
    const mentionApps = vi.fn().mockResolvedValue([]);
    Object.assign(window.vela!, { shell: { defaultBrowserTabs: external, mentionApps } });
    listFiles.mockResolvedValue([{ name: "api.ts", path: "api.ts", isDir: false }]);
    triggers = useComposerTriggers({
      caret: () => caretAt, value: () => value, setValue, setCaret, focus, refreshTabs,
      tabs: () => [{ id: "t9", title: "API", url: "https://example.org/" }],
    });
    type("@");
    await vi.waitFor(() => expect(triggers.activeItem.value?.label).toBe("api.ts"));
    expect(triggers.categories.value.map(({ id }) => id)).toEqual([
      "file", "app", "folder", "internal", "external", "agent", "project",
    ]);
    expect(triggers.category.value).toBe("file");
    expect(mentionApps).not.toHaveBeenCalled();
    expect(refreshTabs).not.toHaveBeenCalled();
    type("ap");
    expect(triggers.category.value).toBe("internal");
    expect(triggers.items.value.map(row => row.label)).toEqual(["API"]);
    triggers.setCategory("file");
    type("i");
    expect(triggers.category.value).toBe("file");
    expect(triggers.items.value.map(row => row.label)).toEqual(["api.ts"]);
    triggers.switchCategory(-1);
    expect(triggers.category.value).toBe("project");
    triggers.switchCategory(1);
    expect(triggers.category.value).toBe("file");
    expect(external).not.toHaveBeenCalled();
  });

  it("lists external tabs only on request and never inserts after dismissal", async () => {
    const external = vi.fn().mockResolvedValue({ browser: "Safari", tabs: [{ title: "Vela", url: "https://example.org/" }] });
    Object.assign(window.vela!, { shell: { defaultBrowserTabs: external, mentionApps: async () => [] } });
    type("@");
    expect(external).not.toHaveBeenCalled();
    triggers.setCategory("external");
    await vi.waitFor(() => expect(triggers.activeItem.value?.label).toBe("Vela"));
    triggers.apply(null);
    expect(value).toBe("[@Vela](default-browser:Safari https://example.org/) ");
    type("@");
    triggers.setCategory("external");
    triggers.close();
    await Promise.resolve();
    expect(triggers.items.value).toHaveLength(0);
  });

  it("activates only the chosen internal tab and discards a late selection", async () => {
    const selectTab = vi.fn().mockResolvedValue(true);
    triggers = useComposerTriggers({
      caret: () => caretAt, value: () => value, setValue, setCaret, focus, selectTab,
      tabs: () => [{ id: "t9", title: "API", url: "https://example.org/" }],
    });
    type("@api");
    triggers.apply(null);
    expect(selectTab).toHaveBeenCalledWith("t9");
    triggers.close();
    await Promise.resolve();
    expect(value).toBe("@api");
    triggers.evaluate();
    triggers.apply(null);
    await vi.waitFor(() => expect(value).toBe("[@API](browser-tab:t9 https://example.org/) "));
  });

  it("filters folders before limiting rows and handles spaces", async () => {
    Object.assign(window.vela!, { shell: { mentionApps: async () => [] } });
    listFiles.mockResolvedValue([
      ...Array.from({ length: 50 }, (_, i) => ({ name: "x" + i, path: "x" + i, isDir: false })),
      { name: "测试 目录", path: "src/测试 目录", isDir: true },
    ]);
    type("@");
    triggers.setCategory("folder");
    await vi.waitFor(() => expect(triggers.activeItem.value?.icon).toBe("dir"));
    triggers.apply(null);
    expect(value).toBe("[@测试 目录](folder:src/测试 目录) ");
  });

  it("drops a previous workspace's delayed file listing", async () => {
    let root = "a";
    let finish!: (rows: unknown[]) => void;
    listFiles.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce([{ name: "B", path: "B" }]);
    triggers = useComposerTriggers({ caret: () => caretAt, value: () => value, setValue, setCaret, focus, rootPath: () => root });
    type("@");
    root = "b";
    triggers.close();
    triggers.evaluate();
    await vi.waitFor(() => expect(triggers.activeItem.value?.label).toBe("B"));
    finish([{ name: "A", path: "A" }]);
    await Promise.resolve();
    expect(triggers.activeItem.value?.label).toBe("B");
  });
});

it("does not select a matching file while application discovery is pending", async () => {
  let finish!: (rows: unknown[]) => void;
  const list = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  try {
    Object.assign(window.vela!, { shell: { mentionApps: list } });
    listFiles.mockResolvedValue([{ name: "figures.ts", path: "figures.ts", isDir: false }]);
    type("@fig");
    await Promise.resolve();
    expect(triggers.activeItem.value?.label).toBe("figures.ts");
    const press = () => triggers.onKeydown({ key: "Enter", preventDefault: vi.fn() } as unknown as KeyboardEvent);
    expect(press()).toBe(true);
    expect(value).toBe("@fig");
    finish([{ id: "com.figma.Desktop", name: "Figma" }]);
    await vi.waitFor(() => expect(triggers.activeItem.value?.label).toBe("Figma"));
    press();
    expect(value).toBe("[@Figma](computer-use:com.figma.Desktop) ");
  } finally {
    vi.restoreAllMocks();
  }
});
