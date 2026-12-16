import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import McpDialog from "@/components/sidebar/McpDialog.vue";

import type { DOMWrapper, VueWrapper } from "@vue/test-utils";
import type { McpDiscoveredServer, McpServerConfig, McpServerStatus, McpToolInfo } from "@vela/shared";

let pinia: ReturnType<typeof createPinia>;

const setServers = vi.fn();
const scan = vi.fn();
const authorize = vi.fn();

function statusOf(
  config: McpServerConfig,
  // 工具条目允许省略 serverId（由 helper 补齐），简化各用例的 fixture
  patch: Omit<Partial<McpServerStatus>, "tools"> & {
    tools?: Array<Omit<McpToolInfo, "serverId"> & { serverId?: string }>;
  } = {},
): McpServerStatus {
  // 工具条目按类型要求补齐 serverId（固定取 config.id）
  const { tools: toolFixtures, ...rest } = patch;
  const tools: McpToolInfo[] = (toolFixtures ?? []).map((tool) => ({
    serverId: config.id,
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  return { config, state: "stopped", tools, ...rest };
}

async function mountWith(
  statuses: McpServerStatus[],
  discovered: McpDiscoveredServer[] = [],
): Promise<VueWrapper> {
  let current = statuses;
  setServers.mockImplementation(async (servers: McpServerConfig[]) => {
    current = servers.map((config) => statusOf(config));
    return current;
  });
  scan.mockResolvedValue(discovered);
  vi.stubGlobal("vela", {
    agent: { setSettings: vi.fn(), listSkills: vi.fn().mockResolvedValue([]) },
    mcp: {
      list: vi.fn().mockImplementation(async () => current),
      setServers,
      scan,
      authorize,
    },
    workspace: { list: vi.fn().mockResolvedValue([]) },
    session: { create: vi.fn() },
    shell: { platformInfo: vi.fn().mockResolvedValue({}) },
  });
  const wrapper = mount(McpDialog, {
    global: {
      plugins: [pinia],
      stubs: {
        // Dialog 桩按 open 渲染内容：添加/编辑子弹窗与删除确认共用
        Dialog: { props: ["open"], template: '<div v-if="open"><slot /></div>' },
        DialogContent: true,
        DialogHeader: true,
        DialogTitle: true,
        DialogDescription: true,
        // Select 是 reka-ui 组合件，用按钮桩驱动 transport 切换
        Select: {
          props: ["modelValue"],
          emits: ["update:modelValue"],
          template: `
            <div>
              <button type="button" data-transport="stdio" @click="$emit('update:modelValue', 'stdio')">切 stdio</button>
              <button type="button" data-transport="http" @click="$emit('update:modelValue', 'http')">切 http</button>
            </div>
          `,
        },
        SelectTrigger: true,
        SelectValue: true,
        SelectContent: true,
        SelectItem: true,
      },
      renderStubDefaultSlot: true,
    },
    attachTo: document.body,
  });
  // 页面挂载即渲染并触发 onMounted 的 load()
  await flushPromises();
  return wrapper;
}

function inputByPlaceholder(wrapper: VueWrapper, text: string): DOMWrapper<HTMLInputElement> {
  const input = wrapper
    .findAll("input")
    .find((item) => item.attributes("placeholder")?.includes(text));
  expect(input, `找不到 placeholder 含 ${text} 的输入框`).toBeTruthy();
  return input as DOMWrapper<HTMLInputElement>;
}

function buttonByText(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll("button").find((item) => item.text().trim() === text);
  expect(button, `找不到文案为 ${text} 的按钮`).toBeTruthy();
  return button!;
}

/** 添加/编辑表单在子弹窗里：先点页头「添加服务」打开 */
async function openAddForm(wrapper: VueWrapper) {
  await buttonByText(wrapper, "添加服务").trigger("click");
  await flushPromises();
}

function formDialog(wrapper: VueWrapper) {
  return wrapper.find('[data-testid="mcp-form-dialog"]');
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
});

afterEach(() => {
  document.body.innerHTML = "";
  disposePinia(pinia);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("McpDialog npx 快捷添加", () => {
  it("解析粘贴命令并保存，等待期间禁用按钮，成功后清空输入", async () => {
    const existing: McpServerConfig = {
      id: "old", name: "old", transport: "stdio", command: "node", args: [], enabled: true,
    };
    const wrapper = await mountWith([statusOf(existing)]);
    await openAddForm(wrapper);
    let finishSave!: (statuses: McpServerStatus[]) => void;
    setServers.mockImplementationOnce(() => new Promise<McpServerStatus[]>((resolve) => {
      finishSave = resolve;
    }));
    const input = inputByPlaceholder(wrapper, "例如 npx");
    await input.setValue("npx @modelcontextprotocol/server-filesystem '/some path'");
    const button = buttonByText(wrapper, "一键添加");
    await button.trigger("click");

    expect(button.attributes("disabled")).toBeDefined();
    expect(setServers).toHaveBeenCalledTimes(1);
    const saved = setServers.mock.calls[0]?.[0] as McpServerConfig[];
    expect(saved[0]).toMatchObject(existing);
    expect(saved[1]).toMatchObject({
      name: "server-filesystem", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/some path"],
      transport: "stdio", enabled: true,
    });
    expect(saved[1]?.id).toBeTruthy();
    expect(() => structuredClone(saved)).not.toThrow();
    await button.trigger("click");
    expect(setServers).toHaveBeenCalledTimes(1);

    finishSave(saved.map((config) => statusOf(config)));
    await flushPromises();
    // 成功后子弹窗关闭，输入随表单一起复位
    expect(formDialog(wrapper).exists()).toBe(false);
    await openAddForm(wrapper);
    expect(inputByPlaceholder(wrapper, "例如 npx").element.value).toBe("");
    wrapper.unmount();
  });

  it("无效命令在快捷入口提示错误，不调用保存", async () => {
    const wrapper = await mountWith([]);
    await openAddForm(wrapper);
    const input = inputByPlaceholder(wrapper, "例如 npx");
    await buttonByText(wrapper, "一键添加").trigger("click");
    expect(wrapper.find('[role="alert"]').text()).toContain("请输入有效的 npx 命令");
    await input.setValue("node server.js");
    await buttonByText(wrapper, "一键添加").trigger("click");
    expect(setServers).not.toHaveBeenCalled();
    expect(input.element.value).toBe("node server.js");
    wrapper.unmount();
  });

  it("同名服务不重复添加", async () => {
    const existing: McpServerConfig = {
      id: "fs", name: "server-filesystem", transport: "stdio", command: "npx", args: [], enabled: true,
    };
    const wrapper = await mountWith([statusOf(existing)]);
    await openAddForm(wrapper);
    await inputByPlaceholder(wrapper, "例如 npx").setValue("npx -y @modelcontextprotocol/server-filesystem /path");
    await buttonByText(wrapper, "一键添加").trigger("click");
    expect(wrapper.find('[role="alert"]').text()).toContain("服务 server-filesystem 已存在");
    expect(setServers).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("保存失败提示并保留输入，可重试成功", async () => {
    const wrapper = await mountWith([]);
    await openAddForm(wrapper);
    const input = inputByPlaceholder(wrapper, "例如 npx");
    await input.setValue("npx -y example-mcp");
    setServers.mockRejectedValueOnce(new Error("disk unavailable"));
    await buttonByText(wrapper, "一键添加").trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("保存 MCP 服务失败，请重试");
    expect(input.element.value).toBe("npx -y example-mcp");
    expect(buttonByText(wrapper, "一键添加").attributes("disabled")).toBeUndefined();
    await buttonByText(wrapper, "一键添加").trigger("click");
    await flushPromises();
    expect(setServers).toHaveBeenCalledTimes(2);
    // 成功后弹窗关闭、错误消失；再次打开时输入为空
    expect(formDialog(wrapper).exists()).toBe(false);
    await openAddForm(wrapper);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(inputByPlaceholder(wrapper, "例如 npx").element.value).toBe("");
    wrapper.unmount();
  });
});

describe("McpDialog 编辑表单", () => {
  const stdioConfig: McpServerConfig = {
    id: "srv-1",
    name: "filesystem",
    transport: "stdio",
    command: "npx",
    args: ["-y", "server-fs", "/path"],
    env: { E: "1" },
    enabled: true,
  };
  const httpConfig: McpServerConfig = {
    id: "srv-2",
    name: "remote",
    transport: "http",
    url: "https://mcp.example.com",
    headers: { Authorization: "Bearer x" },
    enabled: false,
  };

  it("编辑 stdio 服务：预填命令行与环境变量，保存保留 id/enabled", async () => {
    const wrapper = await mountWith([statusOf(stdioConfig)]);

    await wrapper.find('button[aria-label="编辑 filesystem"]').trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("编辑服务");
    expect(inputByPlaceholder(wrapper, "名称").element.value).toBe("filesystem");
    expect(inputByPlaceholder(wrapper, "命令").element.value).toBe("npx -y server-fs /path");
    // input 值会剥掉换行（HTML 值净化），只断言 JSON 内容
    expect(inputByPlaceholder(wrapper, "环境变量").element.value).toContain('"E": "1"');

    await inputByPlaceholder(wrapper, "名称").setValue("filesystem-renamed");
    await inputByPlaceholder(wrapper, "命令").setValue("node fs.js");
    await buttonByText(wrapper, "保存").trigger("click");
    await flushPromises();

    expect(setServers).toHaveBeenCalledTimes(1);
    const saved = setServers.mock.calls[0]?.[0] as McpServerConfig[];
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      id: "srv-1",
      name: "filesystem-renamed",
      transport: "stdio",
      command: "node",
      args: ["fs.js"],
      enabled: true,
    });
    // 保存后回到添加模式
    expect(wrapper.text()).toContain("添加服务");
    wrapper.unmount();
  });

  it("编辑 http 服务：预填 url 与请求头，保存保留 enabled=false", async () => {
    const wrapper = await mountWith([statusOf(httpConfig)]);

    await wrapper.find('button[aria-label="编辑 remote"]').trigger("click");
    await flushPromises();

    expect(inputByPlaceholder(wrapper, "https://").element.value).toBe("https://mcp.example.com");
    expect(inputByPlaceholder(wrapper, "附加请求头").element.value).toContain('"Authorization": "Bearer x"');

    await buttonByText(wrapper, "保存").trigger("click");
    await flushPromises();

    const saved = setServers.mock.calls[0]?.[0] as McpServerConfig[];
    expect(saved[0]).toMatchObject({
      id: "srv-2",
      transport: "http",
      url: "https://mcp.example.com",
      headers: { Authorization: "Bearer x" },
      enabled: false,
    });
    wrapper.unmount();
  });

  it("取消编辑清空表单回到添加模式", async () => {
    const wrapper = await mountWith([statusOf(stdioConfig)]);

    await wrapper.find('button[aria-label="编辑 filesystem"]').trigger("click");
    await flushPromises();
    await buttonByText(wrapper, "取消").trigger("click");
    await flushPromises();

    // 弹窗关闭；再次打开添加表单时字段为空
    expect(formDialog(wrapper).exists()).toBe(false);
    await openAddForm(wrapper);
    expect(inputByPlaceholder(wrapper, "名称").element.value).toBe("");
    expect(setServers).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("添加校验：名称/命令/环境变量 JSON 均有错误提示且不落库", async () => {
    const wrapper = await mountWith([]);
    await openAddForm(wrapper);

    // 空名称
    await buttonByText(wrapper, "添加").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("请填写服务名称");
    expect(setServers).not.toHaveBeenCalled();

    // 空命令
    await inputByPlaceholder(wrapper, "名称").setValue("fs");
    await buttonByText(wrapper, "添加").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("请填写启动命令");

    // 环境变量非 JSON
    await inputByPlaceholder(wrapper, "命令").setValue("npx -y fs");
    await inputByPlaceholder(wrapper, "环境变量").setValue("not-json");
    await buttonByText(wrapper, "添加").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("环境变量不是合法 JSON");
    expect(setServers).not.toHaveBeenCalled();

    // 合法后成功添加
    await inputByPlaceholder(wrapper, "环境变量").setValue('{"K":"v"}');
    await buttonByText(wrapper, "添加").trigger("click");
    await flushPromises();
    expect(setServers).toHaveBeenCalledTimes(1);
    const saved = setServers.mock.calls[0]?.[0] as McpServerConfig[];
    expect(saved[0]).toMatchObject({ name: "fs", command: "npx", args: ["-y", "fs"], env: { K: "v" } });
    wrapper.unmount();
  });

  it("http 校验：地址须 http(s) 开头，请求头须合法 JSON", async () => {
    const wrapper = await mountWith([]);
    await openAddForm(wrapper);

    await buttonByText(wrapper, "切 http").trigger("click");
    await inputByPlaceholder(wrapper, "名称").setValue("remote");

    await buttonByText(wrapper, "添加").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("请填写 http(s):// 开头的服务地址");

    await inputByPlaceholder(wrapper, "https://").setValue("ftp://x");
    await buttonByText(wrapper, "添加").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("请填写 http(s):// 开头的服务地址");

    await inputByPlaceholder(wrapper, "https://").setValue("https://mcp.example.com");
    await inputByPlaceholder(wrapper, "附加请求头").setValue("{bad");
    await buttonByText(wrapper, "添加").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("请求头不是合法 JSON");
    expect(setServers).not.toHaveBeenCalled();

    await inputByPlaceholder(wrapper, "附加请求头").setValue('{"Authorization":"Bearer x"}');
    await buttonByText(wrapper, "添加").trigger("click");
    await flushPromises();
    const saved = setServers.mock.calls[0]?.[0] as McpServerConfig[];
    expect(saved[0]).toMatchObject({
      transport: "http",
      url: "https://mcp.example.com",
      headers: { Authorization: "Bearer x" },
    });
    wrapper.unmount();
  });

  it("保存传给 IPC 的载荷是可结构化克隆的纯对象（含既有服务的响应式条目）", async () => {
    const wrapper = await mountWith([statusOf(stdioConfig)]);
    await openAddForm(wrapper);

    await buttonByText(wrapper, "切 http").trigger("click");
    await inputByPlaceholder(wrapper, "名称").setValue("mobbin");
    await inputByPlaceholder(wrapper, "https://").setValue("https://api.mobbin.com/mcp");
    await buttonByText(wrapper, "添加").trigger("click");
    await flushPromises();

    expect(setServers).toHaveBeenCalledTimes(1);
    const saved = setServers.mock.calls[0]?.[0] as McpServerConfig[];
    // Vue 响应式 Proxy 无法穿过 contextBridge（structured clone 会抛错），载荷必须是纯对象
    expect(() => structuredClone(saved)).not.toThrow();
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ id: "srv-1", name: "filesystem" });
    expect(saved[1]).toMatchObject({ name: "mobbin", transport: "http", url: "https://api.mobbin.com/mcp" });
    // 保存后子弹窗关闭
    expect(formDialog(wrapper).exists()).toBe(false);
    wrapper.unmount();
  });

  it("保存编辑时目标已不在列表则直接复位表单", async () => {
    const wrapper = await mountWith([statusOf(stdioConfig)]);

    await wrapper.find('button[aria-label="编辑 filesystem"]').trigger("click");
    // 列表被外部清空后保存 → cancelEdit 而非 setServers
    setServers.mockClear();
    (window as { vela?: { mcp?: { list?: unknown } } }).vela!.mcp!.list = vi.fn().mockResolvedValue([]);
    await buttonByText(wrapper, "刷新状态").trigger("click");
    await flushPromises();

    await buttonByText(wrapper, "保存").trigger("click");
    await flushPromises();
    expect(setServers).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("添加服务");
    wrapper.unmount();
  });

  it("移除服务：若正编辑该服务则先取消编辑", async () => {
    const wrapper = await mountWith([statusOf(stdioConfig)]);

    await wrapper.find('button[aria-label="编辑 filesystem"]').trigger("click");
    await wrapper.find('button[aria-label="移除服务 filesystem"]').trigger("click");
    await flushPromises();
    expect(setServers).not.toHaveBeenCalled();
    await buttonByText(wrapper, "移除服务").trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("添加服务");
    expect(setServers).toHaveBeenCalledTimes(1);
    expect(setServers.mock.calls[0]?.[0]).toHaveLength(0);
    wrapper.unmount();
  });
});

describe("McpDialog 工具列表与参数摘要", () => {
  const withTools: McpServerStatus = statusOf(
    {
      id: "srv-t",
      name: "tools",
      transport: "stdio",
      command: "tool-srv",
      args: [],
      enabled: true,
    },
    {
      state: "running",
      tools: [
        {
          name: "read_file",
          description: "读取文件",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" }, offset: { type: "number" } },
            required: ["path"],
          },
        },
        {
          name: "no_desc",
          description: "",
          inputSchema: { type: "object" },
        },
      ],
    },
  );

  it("刷新失败保留可用清单，并支持重试", async () => {
    const wrapper = await mountWith([withTools]);
    const list = vi.mocked(window.vela!.mcp.list);
    list.mockRejectedValueOnce(new Error("offline"));
    const refresh = wrapper.findAll("button").find(item => item.text().includes("刷新状态"))!;
    await refresh.trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("重试");
    expect(wrapper.get('button[aria-expanded="false"]').text()).toContain("2");
    await refresh.trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("工具明细默认收起，点击工具行展开描述与参数摘要", async () => {
    const wrapper = await mountWith([withTools]);

    // 运行中的服务也默认收起。刷新不能替用户打开或关闭清单。
    const toggle = wrapper.get('button[aria-expanded="false"]');
    expect(wrapper.text()).not.toContain("read_file");
    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    await wrapper.findAll("button").find(item => item.text().includes("刷新状态"))!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("read_file");
    expect(wrapper.text()).not.toContain("读取文件");
    expect(wrapper.text()).not.toContain("参数：path: string，offset: number?");

    // 点击工具行展开
    const toolButton = wrapper.findAll("button").find((item) => item.text().includes("read_file"));
    expect(toolButton).toBeTruthy();
    await toolButton!.trigger("click");
    expect(wrapper.text()).toContain("读取文件");
    // 必填无问号，可选带问号
    expect(wrapper.text()).toContain("参数：path: string，offset: number?");

    // 无描述回退，schema 无 properties 时不渲染参数行
    const noDescButton = wrapper.findAll("button").find((item) => item.text().includes("no_desc"));
    expect(noDescButton).toBeTruthy();
    await noDescButton!.trigger("click");
    expect(wrapper.text()).toContain("无描述");
    expect(wrapper.text()).not.toContain("参数：…");

    // 再次点击收起
    await toolButton!.trigger("click");
    expect(wrapper.text()).not.toContain("读取文件");
    wrapper.unmount();
  });

  it("超过 6 个参数截断为前 6 个并加省略号", async () => {
    const props: Record<string, { type: string }> = {};
    for (const name of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
      props[name] = { type: "string" };
    }
    const many: McpServerStatus = statusOf(
      { id: "srv-m", name: "many", transport: "stdio", command: "m", args: [], enabled: true },
      {
        state: "running",
        tools: [{ name: "many_args", description: "", inputSchema: { type: "object", properties: props } }],
      },
    );
    const wrapper = await mountWith([many]);

    await wrapper.get('button[aria-expanded="false"]').trigger("click");
    const toolButton = wrapper.findAll("button").find((item) => item.text().includes("many_args"));
    expect(toolButton).toBeTruthy();
    await toolButton!.trigger("click");

    const summary = wrapper.findAll("p").find((item) => item.text().startsWith("参数："))?.text() ?? "";
    expect(summary).toContain("f: string");
    expect(summary.endsWith("…")).toBe(true);
    expect(summary).not.toContain("g:");
    wrapper.unmount();
  });

  it("工具面板可折叠切换，运行中无工具显示无工具", async () => {
    const emptyRunning = statusOf(
      { id: "srv-e", name: "empty", transport: "stdio", command: "e", args: [], enabled: true },
      { state: "running", tools: [] },
    );
    const wrapper = await mountWith([emptyRunning]);

    await wrapper.get('button[aria-expanded="false"]').trigger("click");
    expect(wrapper.text()).toContain("无工具");

    const toggle = wrapper.find('button[aria-expanded="true"]');
    expect(toggle.exists()).toBe(true);
    await toggle.trigger("click");
    expect(wrapper.text()).not.toContain("无工具");
    expect(wrapper.find('button[aria-expanded="false"]').exists()).toBe(true);
    wrapper.unmount();
  });
});

describe("McpDialog 状态、扫描与说明", () => {
  it("错误服务显示错误原因与错误状态文案，停止/启动中各有标签", async () => {
    const configs: McpServerConfig[] = [
      { id: "a", name: "err-srv", transport: "stdio", command: "x", args: [], enabled: true },
      { id: "b", name: "start-srv", transport: "stdio", command: "y", args: [], enabled: true },
      { id: "c", name: "stop-srv", transport: "stdio", command: "z", args: [], enabled: true },
    ];
    const wrapper = await mountWith([
      statusOf(configs[0]!, { state: "error", error: "spawn ENOENT" }),
      statusOf(configs[1]!, { state: "starting" }),
      statusOf(configs[2]!, { state: "stopped" }),
    ]);

    expect(wrapper.text()).toContain("spawn ENOENT");
    expect(wrapper.text()).toContain("错误");
    expect(wrapper.text()).toContain("启动中");
    expect(wrapper.text()).toContain("已停止");
    wrapper.unmount();
  });

  it("扫描发现可导入服务并跳过已导入/重名，逐个导入后提示已导入", async () => {
    const discovered: McpDiscoveredServer[] = [
      {
        config: { id: "d1", name: "codex-srv", transport: "stdio", command: "c1", args: ["--a"], enabled: true },
        source: "Codex",
        sourcePath: "/home/u/.codex/config.toml",
        alreadyImported: false,
      },
      {
        config: { id: "d2", name: "done-srv", transport: "http", url: "https://x", enabled: true },
        source: "Claude",
        sourcePath: "/home/u/.claude.json",
        alreadyImported: true,
      },
    ];
    const wrapper = await mountWith([], discovered);

    await buttonByText(wrapper, "扫描").trigger("click");
    await flushPromises();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain("发现 2 个服务，其中 1 个未导入");
    expect(buttonByText(wrapper, "全部导入").exists()).toBe(true);

    await wrapper.find('button[aria-label="导入 codex-srv"]').trigger("click");
    await flushPromises();

    expect(setServers).toHaveBeenCalledTimes(1);
    const saved = setServers.mock.calls[0]?.[0] as McpServerConfig[];
    expect(saved.map((item) => item.name)).toEqual(["codex-srv"]);
    expect(wrapper.text()).toContain("已导入 codex-srv");
    // 已导入的条目不再显示导入按钮
    expect(wrapper.find('button[aria-label="导入 done-srv"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("全部导入跳过与现有服务重名的条目", async () => {
    const discovered: McpDiscoveredServer[] = [
      {
        config: { id: "d1", name: "fs", transport: "stdio", command: "c1", args: [], enabled: true },
        source: "Cursor",
        sourcePath: "/home/u/.cursor/mcp.json",
        alreadyImported: false,
      },
      {
        config: { id: "d2", name: "fresh", transport: "stdio", command: "c2", args: [], enabled: true },
        source: "Cursor",
        sourcePath: "/home/u/.cursor/mcp.json",
        alreadyImported: false,
      },
    ];
    const existing: McpServerConfig = {
      id: "dup",
      name: "fs",
      transport: "stdio",
      command: "old",
      args: [],
      enabled: true,
    };
    const wrapper = await mountWith([statusOf(existing)], discovered);

    await buttonByText(wrapper, "扫描").trigger("click");
    await flushPromises();
    await buttonByText(wrapper, "全部导入").trigger("click");
    await flushPromises();

    const saved = setServers.mock.calls.at(-1)?.[0] as McpServerConfig[];
    expect(saved.map((item) => item.name).sort()).toEqual(["fresh", "fs"]);
    expect(saved.find((item) => item.name === "fs")?.id).toBe("dup");
    wrapper.unmount();
  });

  it("扫描无结果与全部已导入时给出对应提示", async () => {
    let wrapper = await mountWith([]);
    await buttonByText(wrapper, "扫描").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("未在本机其它工具或当前仓库发现 MCP 配置");
    wrapper.unmount();

    wrapper = await mountWith([], [
      {
        config: { id: "d", name: "x", transport: "stdio", command: "c", args: [], enabled: true },
        source: "Codex",
        sourcePath: "/p",
        alreadyImported: true,
      },
    ]);
    await buttonByText(wrapper, "扫描").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("发现 1 个服务，其中 0 个未导入");
    // 全部已导入时不显示批量导入按钮
    expect(wrapper.findAll("button").some((b) => b.text().trim() === "全部导入")).toBe(false);
    wrapper.unmount();
  });

  it("列表优先：常驻区不渲染添加表单，点「添加服务」才打开子弹窗", async () => {
    const config: McpServerConfig = {
      id: "srv-list",
      name: "listed",
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      enabled: true,
    };
    const wrapper = await mountWith([statusOf(config)]);

    // 常驻区只有服务行，没有名称/命令输入框
    expect(formDialog(wrapper).exists()).toBe(false);
    expect(wrapper.findAll("input").some((item) => item.attributes("placeholder")?.includes("名称"))).toBe(false);

    await openAddForm(wrapper);
    expect(formDialog(wrapper).exists()).toBe(true);
    expect(inputByPlaceholder(wrapper, "名称").exists()).toBe(true);

    // 关闭后回到列表
    await buttonByText(wrapper, "取消").trigger("click");
    await flushPromises();
    expect(formDialog(wrapper).exists()).toBe(false);
    wrapper.unmount();
  });

  it("主动调用说明渲染 mcp__服务__工具 与配置写入位置", async () => {
    const wrapper = await mountWith([]);
    expect(wrapper.text()).toContain("mcp__服务__工具");
    expect(wrapper.text()).toContain("~/.vela/mcp.json");
    // 空列表给出引导
    expect(wrapper.text()).toContain("尚未配置 MCP 服务。");
    wrapper.unmount();
  });

  it("未配置列表为空时显示引导文案，配置后计数更新", async () => {
    const config: McpServerConfig = {
      id: "s",
      name: "one",
      transport: "stdio",
      command: "c",
      args: [],
      enabled: true,
    };
    const wrapper = await mountWith([statusOf(config)]);
    expect(wrapper.text()).toContain("已配置 1 个服务");
    wrapper.unmount();
  });
});

describe("McpDialog needs-auth OAuth 授权", () => {
  const oauthConfig: McpServerConfig = {
    id: "srv-oauth",
    name: "remote-oauth",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    enabled: true,
  };

  it("needs-auth 状态显示需要授权徽标与授权登录按钮", async () => {
    const wrapper = await mountWith([statusOf(oauthConfig, { state: "needs-auth" })]);

    expect(wrapper.text()).toContain("需要授权");
    const button = buttonByText(wrapper, "授权登录");
    expect(button.attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("点击授权登录调用 authorize(serverId)，resolve 后状态变为运行中", async () => {
    authorize.mockImplementation(async () => [
      statusOf(oauthConfig, {
        state: "running",
        tools: [{ name: "search", description: "搜索", inputSchema: { type: "object" } }],
      }),
    ]);
    const wrapper = await mountWith([statusOf(oauthConfig, { state: "needs-auth" })]);

    await buttonByText(wrapper, "授权登录").trigger("click");
    await flushPromises();

    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledWith("srv-oauth");
    expect(wrapper.text()).toContain("运行中");
    expect(wrapper.findAll("button").some((item) => item.text().trim() === "授权登录")).toBe(false);
    wrapper.unmount();
  });

  it("授权 reject 时按行展示错误且按钮恢复可点，重试成功后清除错误", async () => {
    authorize.mockRejectedValueOnce(new Error("授权超时/已取消"));
    const wrapper = await mountWith([statusOf(oauthConfig, { state: "needs-auth" })]);

    await buttonByText(wrapper, "授权登录").trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("授权超时/已取消");
    expect(wrapper.text()).toContain("需要授权");
    const restored = buttonByText(wrapper, "授权登录");
    expect(restored.attributes("disabled")).toBeUndefined();

    authorize.mockResolvedValueOnce([statusOf(oauthConfig, { state: "running", tools: [] })]);
    await restored.trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("运行中");
    expect(wrapper.text()).not.toContain("授权超时/已取消");
    wrapper.unmount();
  });
});
