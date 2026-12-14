import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ExpertsSection from "@/components/settings/sections/ExpertsSection.vue";

import type { VueWrapper } from "@vue/test-utils";
import type { ExpertProfile } from "@vela/shared";

let pinia: ReturnType<typeof createPinia>;
let wrapper: VueWrapper | null = null;

function profile(patch: Partial<ExpertProfile> = {}): ExpertProfile {
  return {
    id: "expert-1",
    name: "前端专家",
    scope: "页面与组件实现",
    instructions: "你是一名资深前端工程师。",
    model: null,
    enabled: true,
    ...patch,
  };
}

/** window.vela 桩：专家列表 / 模板 / 保存 / AI 配置；models 只需够 ExpertsSection 的 refresh 走通 */
function stubZen(
  options: {
    experts?: ExpertProfile[];
    templates?: ExpertProfile[];
    save?: (rows: ExpertProfile[]) => Promise<ExpertProfile[]>;
    providers?: unknown[];
    aiAutoConfig?: () => Promise<unknown[]>;
    aiOptimize?: () => Promise<{ instructions: string }>;
  } = {},
) {
  const list = vi.fn().mockResolvedValue(options.experts ?? []);
  const templates = vi.fn().mockResolvedValue(options.templates ?? []);
  const save = vi.fn(options.save ?? (async (rows: ExpertProfile[]) => rows));
  const aiAutoConfig = vi.fn(options.aiAutoConfig ?? (async () => []));
  const aiOptimize = vi.fn(options.aiOptimize ?? (async () => ({ instructions: "" })));
  const providers = options.providers ?? [];
  vi.stubGlobal("vela", {
    experts: { list, save, templates, aiAutoConfig, aiOptimize },
    models: {
      list: vi.fn().mockResolvedValue(providers),
      selection: vi.fn().mockResolvedValue(
        providers.length ? { providerId: "p1", modelId: "m1" } : { providerId: null, modelId: null },
      ),
    },
  });
  return { list, save, templates, aiAutoConfig, aiOptimize };
}

/** 一个已启用供应商 + 一个已启用模型，给 AI 配置流程选执行模型用 */
function providerSummary() {
  return {
    id: "p1",
    name: "供应商一",
    protocol: "openai-chat",
    baseUrl: "https://api.example.com",
    enabled: true,
    hasApiKey: true,
    apiKeyMask: "••••",
    models: [{ id: "m1", name: "模型一", enabled: true }],
    createdAt: 0,
    updatedAt: 0,
  };
}

async function mountSection(): Promise<VueWrapper> {
  wrapper = mount(ExpertsSection, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(text),
  );
  if (!found) {
    throw new Error(`找不到文案含「${text}」的按钮`);
  }
  return found;
}

function setInputValue(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!input) {
    throw new Error(`找不到输入框 ${selector}`);
  }
  input.value = value;
  input.dispatchEvent(new Event("input"));
}

/** 模拟 Electron IPC 的结构化克隆：Vue 响应式 Proxy 过不去，会和真实保存一样抛错 */
function saveThroughStructuredClone(rows: ExpertProfile[]): ExpertProfile[] {
  return structuredClone(rows);
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  disposePinia(pinia);
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("ExpertsSection", () => {
  it("渲染专家列表：名称、适用任务与停用标记", async () => {
    stubZen({
      experts: [
        profile(),
        profile({ id: "expert-2", name: "运维专家", scope: "部署与排障", enabled: false }),
      ],
    });
    await mountSection();

    const text = document.body.textContent ?? "";
    expect(text).toContain("前端专家");
    expect(text).toContain("页面与组件实现");
    expect(text).toContain("运维专家");
    expect(text).toContain("已停用");
  });

  it("从模板添加：生成新 id、名字带副本后缀并立即保存", async () => {
    const template = profile({ id: "tpl-1", name: "后端专家", scope: "接口与数据模型" });
    const { save } = stubZen({ experts: [], templates: [template] });
    await mountSection();

    buttonByText("从模板添加").click();
    await flushPromises();
    buttonByText("后端专家").click();
    await flushPromises();

    expect(save).toHaveBeenCalledTimes(1);
    const rows = save.mock.calls[0]![0] as ExpertProfile[];
    expect(rows).toHaveLength(1);
    const copy = rows[0]!;
    expect(copy.id).not.toBe("tpl-1");
    expect(copy.id).toBeTruthy();
    expect(copy.name).toBe("后端专家（副本）");
    expect(copy.scope).toBe("接口与数据模型");
  });

  it("保存失败时保留表单输入并提示错误", async () => {
    const { save } = stubZen({
      experts: [],
      save: async () => {
        throw new Error("磁盘只读");
      },
    });
    await mountSection();

    buttonByText("添加专家").click();
    await flushPromises();
    setInputValue("#expert-name", "数据专家");
    setInputValue("#expert-scope", "检索与清洗");
    await flushPromises();

    buttonByText("保存").click();
    await flushPromises();

    expect(save).toHaveBeenCalledTimes(1);
    const nameInput = document.querySelector<HTMLInputElement>("#expert-name");
    expect(nameInput?.value).toBe("数据专家");
    expect(document.querySelector<HTMLInputElement>("#expert-scope")?.value).toBe("检索与清洗");
    expect(document.body.textContent ?? "").toContain("保存失败");
  });

  // 回归：保存参数含 Vue 响应式 Proxy 时，Electron IPC 结构化克隆会抛
  // "An object could not be cloned"，用户看到「保存失败」。
  it("编辑已指定模型的专家并保存：save 参数可直接结构化克隆（回归）", async () => {
    const { save } = stubZen({
      experts: [profile({ model: { providerId: "p1", modelId: "m1" } })],
      save: async (rows) => saveThroughStructuredClone(rows),
    });
    await mountSection();

    document.querySelector<HTMLButtonElement>('button[aria-label^="编辑"]')?.click();
    await flushPromises();
    setInputValue("#expert-instructions", "第一行指令\n第二行指令");
    await flushPromises();

    buttonByText("保存").click();
    await flushPromises();

    expect(save).toHaveBeenCalledTimes(1);
    const received = save.mock.calls[0]![0] as ExpertProfile[];
    const rows = saveThroughStructuredClone(received);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.instructions).toBe("第一行指令\n第二行指令");
    expect(rows[0]!.model).toEqual({ providerId: "p1", modelId: "m1" });
    expect(rows[0]!.enabled).toBe(true);
    expect(document.body.textContent ?? "").not.toContain("保存失败");
  });

  it("只编辑一位继承模型的专家：另一位专家原样保留且 save 参数可克隆（回归）", async () => {
    const other = profile({ id: "expert-2", name: "运维专家", scope: "部署与排障", enabled: false });
    const { save } = stubZen({
      experts: [profile(), other],
      save: async (rows) => saveThroughStructuredClone(rows),
    });
    await mountSection();

    document.querySelector<HTMLButtonElement>('button[aria-label^="编辑"]')?.click();
    await flushPromises();
    setInputValue("#expert-instructions", "改过的指令\n带换行");
    await flushPromises();

    buttonByText("保存").click();
    await flushPromises();

    expect(save).toHaveBeenCalledTimes(1);
    const rows = saveThroughStructuredClone(save.mock.calls[0]![0] as ExpertProfile[]);
    expect(rows).toHaveLength(2);
    expect(rows.map((item) => item.id)).toEqual(["expert-1", "expert-2"]);
    expect(rows[0]!.instructions).toBe("改过的指令\n带换行");
    expect(rows[0]!.model).toBe(null);
    expect(rows[1]).toEqual({
      id: "expert-2",
      name: "运维专家",
      scope: "部署与排障",
      instructions: "你是一名资深前端工程师。",
      model: null,
      enabled: false,
    });
    expect(document.body.textContent ?? "").not.toContain("保存失败");
  });

  it("AI 自动配置：选执行模型 → 生成建议清单 → 应用写回", async () => {
    const { save, aiAutoConfig } = stubZen({
      experts: [
        profile(),
        profile({ id: "expert-2", name: "运维专家", scope: "部署与排障", model: null }),
      ],
      providers: [providerSummary()],
      aiAutoConfig: async () => [
        {
          id: "expert-1",
          name: "前端专家",
          model: { providerId: "p1", modelId: "m1" },
          instructions: "改写后的前端指令：复用既有组件，只改前端文件。",
        },
        {
          id: "expert-2",
          name: "运维专家",
          model: null,
          instructions: "改写后的运维指令：先只读排查再动手。",
          scope: "构建、部署与排障",
        },
      ],
      save: async (rows) => saveThroughStructuredClone(rows),
    });
    await mountSection();

    buttonByText("AI 自动配置").click();
    await flushPromises();
    buttonByText("生成建议").click();
    await flushPromises();

    expect(aiAutoConfig).toHaveBeenCalledTimes(1);
    const target = (aiAutoConfig.mock.calls[0] as unknown[])[0] as {
      providerId: string;
      modelId: string;
    };
    expect(target).toEqual({ providerId: "p1", modelId: "m1" });

    const resultText = document.body.textContent ?? "";
    expect(resultText).toContain("配置建议");
    expect(resultText).toContain("改写后的前端指令");
    expect(resultText).toContain("改写后的运维指令");

    buttonByText("应用建议").click();
    await flushPromises();

    expect(save).toHaveBeenCalledTimes(1);
    const rows = saveThroughStructuredClone(save.mock.calls[0]![0] as ExpertProfile[]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.instructions).toBe("改写后的前端指令：复用既有组件，只改前端文件。");
    expect(rows[0]!.model).toEqual({ providerId: "p1", modelId: "m1" });
    expect(rows[1]!.instructions).toBe("改写后的运维指令：先只读排查再动手。");
    expect(rows[1]!.model).toBe(null);
    expect(rows[1]!.scope).toBe("构建、部署与排障");
    expect(document.body.textContent ?? "").not.toContain("应用失败");
  });

  it("单专家优化：选模型 → 生成进可编辑区 → 保存只写回该专家", async () => {
    const other = profile({ id: "expert-2", name: "运维专家", scope: "部署与排障" });
    const { save, aiOptimize } = stubZen({
      experts: [profile(), other],
      providers: [providerSummary()],
      aiOptimize: async () => ({ instructions: "优化后的角色指令：先读项目约定再动手。" }),
      save: async (rows) => saveThroughStructuredClone(rows),
    });
    await mountSection();

    document.querySelector<HTMLButtonElement>('button[aria-label^="优化"]')?.click();
    await flushPromises();
    buttonByText("优化").click();
    await flushPromises();

    expect(aiOptimize).toHaveBeenCalledTimes(1);
    const [expertId, target] = aiOptimize.mock.calls[0]! as unknown[];
    expect(expertId).toBe("expert-1");
    expect(target).toEqual({ providerId: "p1", modelId: "m1" });

    const textarea = document.querySelector<HTMLTextAreaElement>("#ai-optimized-instructions");
    expect(textarea?.value).toBe("优化后的角色指令：先读项目约定再动手。");
    // 原文摘要与优化结果同屏可对照
    expect(document.body.textContent ?? "").toContain("原角色指令");
    expect(document.body.textContent ?? "").toContain("你是一名资深前端工程师。");

    // 结果可编辑后再保存
    setInputValue("#ai-optimized-instructions", "人工改过的优化指令");
    await flushPromises();
    buttonByText("保存").click();
    await flushPromises();

    expect(save).toHaveBeenCalledTimes(1);
    const rows = saveThroughStructuredClone(save.mock.calls[0]![0] as ExpertProfile[]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.instructions).toBe("人工改过的优化指令");
    // 另一位专家不受影响
    expect(rows[1]).toEqual(other);
    expect(document.body.textContent ?? "").not.toContain("保存失败");
  });
});

describe("ExpertsSection 样式约束", () => {
  it("编辑弹窗给长指令留出可滚动的编辑区，并限制视口高度", async () => {
    stubZen({ experts: [profile()] });
    await mountSection();

    document.querySelector<HTMLButtonElement>('button[aria-label^="编辑"]')?.click();
    await flushPromises();

    const dialog = document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
    expect(dialog?.className).toContain("max-h-[min(780px,calc(100vh-64px))]");
    expect(dialog?.className).toContain("w-[min(840px,calc(100vw-32px))]");

    const textarea = document.querySelector<HTMLTextAreaElement>("#expert-instructions");
    expect(textarea?.className).toContain("min-h-[220px]");
    expect(textarea?.className).toContain("break-words");
    const scrollArea = textarea?.closest(".overflow-y-auto");
    expect(scrollArea?.querySelector("#expert-name")).toBeTruthy();
    expect(scrollArea?.querySelector('[data-slot="dialog-footer"]')).toBeNull();
  });

  it("长专家名与长模型名不会挤掉开关和操作按钮", async () => {
    const longName = "超长没有空格的专家名称".repeat(4);
    const longScope = "超长适用任务说明".repeat(8);
    stubZen({
      experts: [
        profile({ name: longName, scope: longScope, model: { providerId: "p", modelId: "m".repeat(40) } }),
      ],
    });
    await mountSection();

    const row = document.querySelector<HTMLElement>(".border-b");
    const name = row?.querySelector<HTMLElement>(".truncate");
    expect(name?.className).toContain("truncate");
    // 开关与两个操作按钮不能被长文本挤压
    const actions = [...(row?.querySelectorAll("button[aria-label]") ?? [])];
    expect(actions.length).toBeGreaterThanOrEqual(2);
    for (const action of actions) {
      expect(action.className).toContain("shrink-0");
    }
  });

  it("模板长描述与删除确认长名字允许换行", async () => {
    const template = profile({ id: "tpl-1", name: "后端专家", scope: "很长的说明".repeat(30) });
    stubZen({ experts: [profile({ name: "超长专家名".repeat(10) })], templates: [template] });
    await mountSection();

    buttonByText("从模板添加").click();
    await flushPromises();
    const scope = document.querySelector<HTMLElement>(".line-clamp-3");
    expect(scope?.className).toContain("break-words");

    buttonByText("取消").click();
    await flushPromises();
    const deleteButton = document.querySelector<HTMLButtonElement>('button[aria-label^="删除"]');
    deleteButton?.click();
    await flushPromises();
    const description = document.querySelector<HTMLElement>('[data-slot="dialog-description"]');
    expect(description?.className).toContain("break-words");
  });
});
