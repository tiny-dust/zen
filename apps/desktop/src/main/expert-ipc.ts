import { ipcMain } from "electron";

import type { ExpertAiTarget } from "@vela/shared";

import { autoConfigureExperts, optimizeExpertPrompt } from "./expert-ai-config";
import {
  MAX_SCOPE,
  expertTemplates,
  loadExperts,
  saveExperts,
} from "./expert-store";

/** 专家配置 IPC（设置页读写 ~/.zen/experts.json；保存失败原样抛出给渲染层） */
export function registerExpertIpc(): void {
  ipcMain.handle("experts:list", () => loadExperts());
  ipcMain.handle("experts:save", (_event, input: unknown) => saveExperts(input));
  ipcMain.handle("experts:templates", () => expertTemplates());
  ipcMain.handle("experts:ai-auto-config", async (_event, input: unknown) =>
    autoConfigureExperts({ target: readTarget(input) }),
  );
  ipcMain.handle("experts:ai-optimize", async (_event, input: unknown) => {
    const params = readObject(input, "参数");
    return optimizeExpertPrompt({
      expertId: requiredString(params.expertId, "expertId"),
      target: readTarget(params),
    });
  });
}

function readObject(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${label}必须是对象`);
  }
  return input as Record<string, unknown>;
}

/** 字符串参数：非空 + 长度上限与 expert-store 口径一致 */
function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label}不能为空`);
  }
  const text = value.trim();
  if (text.length > MAX_SCOPE) {
    throw new Error(`${label}长度不能超过 ${MAX_SCOPE}`);
  }
  return text;
}

function readTarget(input: unknown): ExpertAiTarget {
  const params = readObject(input, "参数");
  const target = readObject(params.target, "target");
  return {
    providerId: requiredString(target.providerId, "target.providerId"),
    modelId: requiredString(target.modelId, "target.modelId"),
  };
}
