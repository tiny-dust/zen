import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { nextTick } from "vue";

import TaskFrameworkFields from "@/components/tasks/TaskFrameworkFields.vue";
import { Select } from "@/components/ui/select";
import { i18n } from "@/locales";
import { useModelsStore } from "@/stores/models";

import type { ProviderSummary, TaskRunSelection } from "@vela/shared";

function provider(id: string, overrides: Partial<ProviderSummary> = {}): ProviderSummary {
  return {
    id, name: id, protocol: "openai-chat", baseUrl: "", enabled: true, hasApiKey: true,
    apiKeyMask: "", createdAt: 0, updatedAt: 0,
    models: [{ id: "same", name: "Model", enabled: true, capabilities: { toolCall: true } }],
    ...overrides,
  };
}

function fields(modelValue: TaskRunSelection = { framework: "vela" }) {
  return mount(TaskFrameworkFields, { props: { modelValue, tools: ["read"] } });
}

afterEach(() => { i18n.global.locale.value = "zh-CN"; });

describe("TaskFrameworkFields", () => {
  it("未配置模型时只允许内置默认值，不提供远程执行器", async () => {
    const wrapper = fields();
    expect(wrapper.get('[data-testid="task-framework"]').text()).toBe("Vela");
    expect(wrapper.get('[data-testid="task-framework-model"]').attributes("disabled")).toBeDefined();
    expect(wrapper.emitted("issue")).toEqual([[""]]);
    const framework = wrapper.getComponent(Select);
    framework.vm.$emit("update:modelValue", "string:deepseek-superagent");
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    framework.vm.$emit("update:modelValue", "string:openai-agents");
    expect(wrapper.emitted("update:modelValue")).toEqual([[{ framework: "openai-agents" }]]);
    await wrapper.setProps({ modelValue: { framework: "openai-agents" } });
    expect(wrapper.get('[role="status"]').text()).toContain("API Key");
    expect(wrapper.emitted("issue")?.at(-1)).toEqual([wrapper.get('[role="status"]').text()]);
    wrapper.unmount();
  });

  it("只在初始化带入当前模型，之后全局变化不会换掉任务模型", async () => {
    const models = useModelsStore();
    models.providers = [provider("a"), provider("b")];
    models.selection = { providerId: "b", modelId: "same" };
    const wrapper = fields();
    const initial = { framework: "vela", providerId: "b", model: "same" } as const;
    expect(wrapper.emitted("update:modelValue")).toEqual([[initial]]);
    await wrapper.setProps({ modelValue: initial });
    models.selection = { providerId: "a", modelId: "same" };
    await nextTick();
    expect(wrapper.get('[data-testid="task-framework-model"]').text()).toBe("b / Model");
    wrapper.getComponent(Select).vm.$emit("update:modelValue", "string:deep-agents");
    expect(wrapper.emitted("update:modelValue")).toEqual([[initial], [{ ...initial, framework: "deep-agents" }]]);
    models.providers[1]!.enabled = false;
    await nextTick();
    expect(wrapper.get('[role="status"]').text()).toContain("重新选择");
    expect(wrapper.emitted("update:modelValue")).toHaveLength(2);
    wrapper.unmount();
  });

  it.each(["openai-agents", "deep-agents", "deepseek-superagent-local"] as const)("%s 只接受已启用的工具模型，不替换不兼容的原选择", async (framework) => {
    const models = useModelsStore();
    models.providers = [
      provider("oauth", { authMode: "chatgpt-oauth" }),
      provider("off", { enabled: false }),
      provider("unsupported", { models: [{ id: "same", name: "Model", enabled: true, capabilities: { toolCall: false } }] }),
      provider("unknown", { models: [{ id: "same", name: "Model", enabled: true }] }),
      provider("disabled", { models: [{ id: "same", name: "Model", enabled: false, capabilities: { toolCall: true } }] }),
      provider("a"), provider("b"),
    ];
    const wrapper = fields({ framework, providerId: "oauth", model: "same" });
    const model = wrapper.findAllComponents(Select)[1]!;
    const choose = (id: string) => model.vm.$emit("update:modelValue", "string:" + JSON.stringify([id, "same"]));
    expect(wrapper.get('[data-testid="task-framework-model"]').attributes("aria-invalid")).toBe("true");
    for (const id of ["oauth", "off", "unsupported", "unknown", "disabled"]) choose(id);
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    choose("b");
    const selected = { framework, providerId: "b", model: "same" };
    expect(wrapper.emitted("update:modelValue")).toEqual([[selected]]);
    await wrapper.setProps({ modelValue: selected });
    expect(wrapper.emitted("issue")?.at(-1)).toEqual([""]);
    expect(wrapper.get('[data-testid="task-framework-model"]').text()).toBe("b / Model");
    expect(models.selection.providerId).toBeNull();
    wrapper.unmount();
  });

  it.each(["deep-agents", "deepseek-superagent-local"] as const)("%s 明确提示后台命令冲突，改回内置后清除错误，保留工具选择", async (framework) => {
    i18n.global.locale.value = "en-US";
    useModelsStore().providers = [provider("a")];
    const wrapper = fields({ framework });
    if (framework === "deepseek-superagent-local") {
      expect(wrapper.get('[data-testid="task-framework"]').text()).toBe("Local · Super-agent");
    }
    expect(wrapper.get('[role="status"]').text()).toContain("Choose a model");
    await wrapper.setProps({ tools: ["shell"] });
    expect(wrapper.get('[role="status"]').text()).toContain("Run commands");
    expect(wrapper.get('[data-testid="task-framework"]').attributes("aria-describedby"))
      .toBe(wrapper.get('[role="status"]').attributes("id"));
    await wrapper.setProps({ modelValue: { framework: "vela" } });
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(wrapper.props("tools")).toEqual(["shell"]);
    expect(wrapper.emitted("issue")?.at(-1)).toEqual([""]);
    wrapper.unmount();
  });
});
