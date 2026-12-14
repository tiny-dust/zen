import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { i18n } from "@/locales";

/**
 * 语言包健康检查：
 * 1. zh-CN / en-US 消息树结构一致（缺 key 会直接露出键名）
 * 2. 每条消息都能通过 vue-i18n 编译（@ / { 等特殊字符必须转义，未转义会在运行期抛错）
 */

function flatten(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object") {
      keys.push(...flatten(value as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys;
}

function messagesOf(locale: string): Record<string, unknown> {
  const all = i18n.global.messages.value as Record<string, Record<string, unknown>>;
  return all[locale] ?? {};
}

describe("locales/messages", () => {
  beforeEach(() => {
    i18n.global.locale.value = "zh-CN";
  });

  it("静态翻译引用可在两个语言包中解析，避免两边一起漏词", () => {
    const keys = ["zh-CN", "en-US"].map((locale) => new Set(flatten(messagesOf(locale))));
    const missing = new Set<string>();
    for (const file of readdirSync("src", { recursive: true, encoding: "utf8" })) {
      if (!/\.(vue|ts)$/.test(file) || /\.test\.|^locales[\\/]/.test(file)) continue;
      const source = readFileSync(`src/${file}`, "utf8");
      for (const match of source.matchAll(/\b(?:t|te)\(\s*["'`]([\w-]+(?:\.[\w-]+)+)["'`]\s*[,)]/g)) {
        if (keys.some((catalog) => !catalog.has(match[1]!))) missing.add(`${file} → ${match[1]}`);
      }
    }
    expect([...missing]).toEqual([]);
  });

  it("zh-CN 与 en-US 的键结构完全一致", () => {
    const zh = flatten(messagesOf("zh-CN")).sort();
    const en = flatten(messagesOf("en-US")).sort();
    expect(en).toEqual(zh);
  });

  it.each([
    ["zh-CN", "图片编辑/生成"],
    ["en-US", "Image edit/generation"],
  ] as const)("%s 提供模型图片编辑/生成开关和徽标的翻译", (locale, label) => {
    i18n.global.locale.value = locale;
    expect(i18n.global.t("settings.models.imageEdit")).toBe(label);
    expect(i18n.global.t("settings.models.capImageEdit")).toBe(label);
  });

  it("语言包非空，且模块不得自我嵌套命名空间", () => {
    // 防回归：模块文件以文件名为命名空间注册，若内部又多包一层同名命名空间
    // （如 mcpapps.ts 导出 {mcpapps: {...}}），键会落错层级且现有断言无法发现
    // （真实发生过：组件渲染出裸键名）。此处直接断言每个命名空间下不存在同名子对象。
    for (const locale of ["zh-CN", "en-US"]) {
      const messages = messagesOf(locale);
      const namespaces = Object.keys(messages);
      expect(namespaces.length, `locale=${locale}`).toBeGreaterThan(0);
      for (const ns of namespaces) {
        const nested = (messages[ns] ?? {}) as Record<string, unknown>;
        const selfNamed = nested[ns];
        if (selfNamed != null && typeof selfNamed === "object") {
          expect(
            selfNamed,
            `locale=${locale} 命名空间 ${ns} 下存在同名子对象（疑似模块内多包了一层命名空间）`,
          ).toBeUndefined();
        }
      }
    }
  });

  it("所有 zh-CN 消息可被 vue-i18n 编译且不等于键名", () => {
    const zh = messagesOf("zh-CN");
    for (const key of flatten(zh)) {
      const rendered = i18n.global.t(key);
      expect(rendered, `key=${key}`).not.toEqual(key);
    }
  });

  it("所有 en-US 消息可被 vue-i18n 编译且不等于键名", () => {
    i18n.global.locale.value = "en-US";
    const en = messagesOf("en-US");
    for (const key of flatten(en)) {
      const rendered = i18n.global.t(key);
      expect(rendered, `key=${key}`).not.toEqual(key);
    }
  });
});

describe("工作集成（飞书任务）命名空间", () => {
  // 文件名即命名空间：文件曾叫 work-integration.ts，被注册成 work-integration，
  // 而组件读的是 workIntegration.*，页面因此直接露出原始键名。
  it.each([
    ["zh-CN", "飞书任务"],
    ["en-US", "Lark tasks"],
  ] as const)("%s 提供侧栏入口文案", (locale, label) => {
    i18n.global.locale.value = locale;
    expect(i18n.global.t("workIntegration.railLabel")).toBe(label);
  });

  it.each(["zh-CN", "en-US"] as const)("%s 的页面文案均已解析", (locale) => {
    i18n.global.locale.value = locale;
    for (const key of [
      "workIntegration.title",
      "workIntegration.tabs.items",
      "workIntegration.item.emptyAll",
    ]) {
      expect(i18n.global.t(key), `key=${key}`).not.toEqual(key);
    }
  });
});

describe("专家模式入口文案", () => {
  // 模板用 chat.expertMode 取文案；键放错层级会直接露出键名（曾经放到 chat.model 下）
  it.each(["zh-CN", "en-US"])("%s 在 chat 顶层提供专家模式文案", (locale) => {
    const chat = (messagesOf(locale).chat ?? {}) as Record<string, unknown>;
    expect(typeof chat.expertMode).toBe("string");
    expect(String(chat.expertMode)).not.toContain("chat.");
    expect(typeof chat.expertModeHint).toBe("string");
    expect(typeof chat.expertModeOn).toBe("string");
  });
});
