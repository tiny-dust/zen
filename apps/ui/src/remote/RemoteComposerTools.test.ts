import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";

import RemoteComposerTools from "./RemoteComposerTools.vue";

const skills = [{ name: "coder", description: "默认编码入口" }];
const tools = [{ server: "shadcn-vue", name: "list_items_in_registries", description: "列出注册表条目" }];
const models = [
  { providerId: "p1", modelId: "m1", label: "Claude Sonnet", providerName: "Anthropic" },
  { providerId: "p1", modelId: "m2", label: "Claude Opus", providerName: "Anthropic" },
];

let wrapper: ReturnType<typeof mount> | null = null;

function mountTools(props: Record<string, unknown> = {}) {
  wrapper = mount(RemoteComposerTools, {
    attachTo: document.body,
    props: {
      skills,
      tools,
      models,
      currentModel: { providerId: "p1", modelId: "m1" },
      disabled: false,
      ...props,
    },
  });
  return wrapper;
}

async function openChip(ariaLabel: string) {
  await wrapper!.get(`[aria-label="${ariaLabel}"]`).trigger("click");
  await flushPromises();
}

async function clickItem(text: string) {
  const item = [...document.body.querySelectorAll<HTMLElement>('[data-slot="command-item"]')]
    .find((element) => element.textContent?.includes(text));
  if (!item) throw new Error(`Missing item: ${text}`);
  item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await flushPromises();
}

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = "";
});

describe("RemoteComposerTools", () => {
  it("渲染技能 / MCP / 当前模型三个 chip", () => {
    const view = mountTools();
    expect(view.get('[aria-label="选择技能"]').text()).toContain("技能");
    expect(view.get('[aria-label="选择 MCP 工具"]').text()).toContain("MCP");
    expect(view.get('[aria-label="切换模型"]').text()).toContain("Claude Sonnet");
  });

  it("选择技能后发出 insert-skill token", async () => {
    mountTools();
    await openChip("选择技能");
    expect(document.body.textContent).toContain("默认编码入口");
    await clickItem("coder");
    expect(wrapper!.emitted("insert-skill")).toEqual([[{ token: "/skill:coder " }]]);
  });

  it("选择 MCP 工具后发出 insert-tool token", async () => {
    mountTools();
    await openChip("选择 MCP 工具");
    await clickItem("list_items_in_registries");
    expect(wrapper!.emitted("insert-tool")).toEqual([[{ token: "#mcp:shadcn-vue.list_items_in_registries " }]]);
  });

  it("模型列表标出当前项，选择其它模型发出 set-model", async () => {
    mountTools();
    await openChip("切换模型");
    const current = document.body.querySelector('[data-slot="command-item"][aria-current="true"]');
    expect(current?.textContent).toContain("Claude Sonnet");
    await clickItem("Claude Opus");
    expect(wrapper!.emitted("set-model")).toEqual([[{ providerId: "p1", modelId: "m2" }]]);
  });

  it("列表为空时给出说明", () => {
    // 空态只看文案，浮层本体换成直出桩件（reka 在 happy-dom 里打开空浮层会被焦点守卫关掉）
    const view = mount(RemoteComposerTools, {
      attachTo: document.body,
      props: { skills: [], tools: [], models: [], currentModel: null, disabled: false },
      global: { stubs: { Popover: { template: "<div><slot /></div>" }, PopoverTrigger: { template: "<span><slot /></span>" }, PopoverContent: { template: "<div><slot /></div>" } } },
    });
    wrapper = view;
    expect(view.get('[aria-label="切换模型"]').text()).toContain("选择模型");
    expect(view.text()).toContain("桌面端未启用任何技能");
    expect(view.text()).toContain("桌面端未启用任何 MCP 服务");
    expect(view.text()).toContain("桌面端未启用任何模型");
  });

  it("disabled 时三个入口不可点", () => {
    const view = mountTools({ disabled: true });
    for (const label of ["选择技能", "选择 MCP 工具", "切换模型"]) {
      expect(view.get(`[aria-label="${label}"]`).attributes("disabled")).toBeDefined();
    }
  });
});
