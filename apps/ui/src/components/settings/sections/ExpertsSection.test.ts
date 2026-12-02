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
