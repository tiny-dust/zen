import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import TaskForm from "@/components/tasks/TaskForm.vue";
import TaskFrameworkFields from "@/components/tasks/TaskFrameworkFields.vue";
import { useModelsStore } from "@/stores/models";
import { useTasksStore } from "@/stores/tasks";

import type { VueWrapper } from "@vue/test-utils";

let pinia: ReturnType<typeof createPinia>;

function buttonByText(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll("button").find((item) => item.text().trim() === text);
  expect(button, `找不到文案为 ${text} 的按钮`).toBeTruthy();
  return button!;
}

let workspaceGroups: unknown[] = [];

async function mountForm(open = true): Promise<VueWrapper> {
  vi.stubGlobal("vela", {
    workspace: { list: vi.fn().mockResolvedValue(workspaceGroups) },
    task: { create: vi.fn() },
    agent: { setSettings: vi.fn() },
  });
  const wrapper = mount(TaskForm, {
    props: { open },
    global: {
      plugins: [pinia],
      stubs: {
        // Dialog 桩按 open 渲染：表单内容内联，便于断言分组与校验
        Dialog: { props: ["open"], template: '<div v-if="open"><slot /></div>' },
        DialogContent: true,
        DialogHeader: true,
        DialogTitle: true,
        DialogDescription: true,
        DialogFooter: true,
        // Select 是 reka-ui 组合件，这里只渲染插槽，表单默认值由组件状态提供
        Select: { template: "<div><slot /></div>" },
        SelectTrigger: { template: "<div><slot /></div>" },
        SelectValue: true,
        SelectContent: { template: "<div><slot /></div>" },
        SelectItem: { template: "<div><slot /></div>" },
      },
      renderStubDefaultSlot: true,
    },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  workspaceGroups = [];
});

afterEach(() => {
  document.body.innerHTML = "";
  disposePinia(pinia);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("TaskForm 宽度与分组", () => {
  it("桌面宽度 720px 且覆盖 DialogContent 默认最大宽度", async () => {
    const wrapper = await mountForm();
    const dialog = wrapper.find('[data-testid="task-form"]');
    expect(dialog.classes()).toContain("w-[min(720px,calc(100vw-48px))]");
    // 弹窗基础类在 sm 断点会压到 384px：靠项目既有的大面板开关放开
    expect(dialog.attributes("data-large-panel")).toBe("true");
    expect(dialog.classes()).toContain("max-h-[min(760px,calc(100vh-80px))]");
    wrapper.unmount();
  });

  it("按四组渲染小标题：目标 / 何时由谁 / 能力与范围 / 其他", async () => {
    const wrapper = await mountForm();

    for (const id of ["goal", "when", "scope", "other"]) {
      expect(wrapper.find(`[data-testid="task-form-group-${id}"]`).exists()).toBe(true);
    }
    expect(wrapper.text()).toContain("目标");
    expect(wrapper.text()).toContain("何时 / 由谁");
    expect(wrapper.text()).toContain("能力与范围");
    expect(wrapper.text()).toContain("其他");
    wrapper.unmount();
  });

  it("描述与完成条件的最小高度分别为 96px / 64px", async () => {
    const wrapper = await mountForm();
    const textareas = wrapper.findAll("textarea");
    expect(textareas).toHaveLength(2);
    expect(textareas[0]!.classes()).toContain("min-h-24");
    expect(textareas[1]!.classes()).toContain("min-h-16");
    wrapper.unmount();
  });

  it("聚焦时刷新工作区分组（打开即刷新行为不变）", async () => {
    const wrapper = await mountForm(false);
    await wrapper.setProps({ open: true });
    await flushPromises();
    const zen = (window as unknown as { vela: { workspace: { list: ReturnType<typeof vi.fn> } } }).vela;
    expect(zen.workspace.list).toHaveBeenCalled();
    wrapper.unmount();
  });
});

it.each([
  ["deep-agents", "Deep Agents"],
  ["deepseek-superagent-local", "DeepSeek Super-agent · 本地"],
] as const)("%s 从选择到确认和任务创建使用相同的框架、供应商和模型", async (framework, label) => {
  const models = useModelsStore();
  models.providers = [{
    id: "p", name: "Local", protocol: "openai-chat", baseUrl: "", enabled: true,
    hasApiKey: true, apiKeyMask: "", createdAt: 0, updatedAt: 0,
    models: [{ id: "code-model", name: "Code", enabled: true, capabilities: { toolCall: true } }],
  }];
  const create = vi.spyOn(useTasksStore(), "create").mockResolvedValue({ error: "test" });
  const wrapper = await mountForm();
  await wrapper.find('input[placeholder*="本周 PR"]').setValue("只读检查");
  await wrapper.find("textarea").setValue("定位缺陷");
  const selection = { framework, providerId: "p", model: "code-model" } as const;
  wrapper.getComponent(TaskFrameworkFields).vm.$emit("update:modelValue", selection);
  await flushPromises();
  await wrapper.get('[data-testid="task-form-next"]').trigger("click");
  expect(wrapper.text()).toContain(label + " · Local · code-model");
  expect(create).not.toHaveBeenCalled();
  await wrapper.get('[data-testid="task-form-create"]').trigger("click");
  expect(create.mock.calls[0]?.[0].executor).toMatchObject({ kind: "agent", tools: ["read"], ...selection });
  wrapper.unmount();
});

describe("TaskForm 必填校验", () => {
  it("空标题阻止进入确认步骤", async () => {
    const wrapper = await mountForm();
    await buttonByText(wrapper, "下一步").trigger("click");
    expect(wrapper.find('[data-testid="task-form-error"]').text()).toContain("请填写标题");
    expect(wrapper.find('[data-testid="task-form-next"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("填了标题但缺目标时仍拦截，且不再停留在确认步骤", async () => {
    const wrapper = await mountForm();
    const titleInput = wrapper.find('input[placeholder*="本周 PR"]');
    await titleInput.setValue("整理风险清单");
    await buttonByText(wrapper, "下一步").trigger("click");
    expect(wrapper.find('[data-testid="task-form-error"]').text()).toContain("请填写目标");
    expect(wrapper.find('[data-testid="task-form-create"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("TaskForm 来源会话", () => {
  it("列出会话作为来源；未选择时提示公共区不建 worktree", async () => {
    workspaceGroups = [
      {
        id: "w1",
        name: "zen",
        path: "/repo/zen",
        kind: "workspace",
        pinned: false,
        archived: false,
        createdAt: 1,
        sessions: [
          {
            id: "s1",
            title: "接入任务流水线",
            workspaceId: "w1",
            draft: "",
            pinned: false,
            archived: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
    ];
    // 来源列表在「打开」时刷新：先以关闭态挂载再打开，才能拿到工作区分组
    const wrapper = await mountForm(false);
    await wrapper.setProps({ open: true });
    await flushPromises();

    expect(wrapper.find('[data-testid="task-form-group-source"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("zen · 接入任务流水线");
    expect(wrapper.text()).toContain("公共区（不建 worktree）");
    expect(wrapper.get('[data-testid="task-form-origin-hint"]').text()).toContain("不建 worktree");
    wrapper.unmount();
  });
});
