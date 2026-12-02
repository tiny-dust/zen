import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ExpertsSection from "@/components/settings/sections/ExpertsSection.vue";

import type { VueWrapper } from "@vue/test-utils";
import type { ExpertProfile } from "@zen/shared";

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

/** window.zen 桩：专家列表 / 模板 / 保存；models 只需够 ExpertsSection 的 refresh 走通 */
function stubZen(
  options: {
    experts?: ExpertProfile[];
    templates?: ExpertProfile[];
    save?: (rows: ExpertProfile[]) => Promise<ExpertProfile[]>;
  } = {},
) {
  const list = vi.fn().mockResolvedValue(options.experts ?? []);
  const templates = vi.fn().mockResolvedValue(options.templates ?? []);
  const save = vi.fn(options.save ?? (async (rows: ExpertProfile[]) => rows));
  vi.stubGlobal("zen", {
    experts: { list, save, templates },
    models: {
      list: vi.fn().mockResolvedValue([]),
      selection: vi.fn().mockResolvedValue({ providerId: null, modelId: null }),
    },
  });
  return { list, save, templates };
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
  const input = document.querySelector<HTMLInputElement>(selector);
  if (!input) {
    throw new Error(`找不到输入框 ${selector}`);
  }
  input.value = value;
  input.dispatchEvent(new Event("input"));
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
