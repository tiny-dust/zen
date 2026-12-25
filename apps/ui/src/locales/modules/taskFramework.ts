import type { LocaleModule } from "../index";

export default {
  "zh-CN": {
    model: "任务模型",
    choose: "选择模型",
    defaultModel: "使用 Vela 默认模型",
    selectModel: "请为任务选择模型。",
    noCompatible: "当前没有可用模型。请在设置中启用支持工具调用的 API Key 模型。",
    unavailable: "原模型已停用或不适用于此框架，请重新选择。",
    shell: "此框架不支持在后台跑命令。请取消「跑命令」或改用 Vela。",
  },
  "en-US": {
    model: "Task model",
    choose: "Choose a model",
    defaultModel: "Use the Vela default model",
    selectModel: "Choose a model for this task.",
    noCompatible: "No compatible model is available. Enable an API key model with tool calling in Settings.",
    unavailable: "The previous model is disabled or incompatible with this framework. Choose another model.",
    shell: "This framework cannot run commands in the background. Clear “Run commands” or switch to Vela.",
  },
} satisfies LocaleModule;
