import type {
  ExpertAiOptimizedPrompt,
  ExpertAiSuggestion,
  ExpertAiTarget,
  ExpertProfile,
  ModelCapabilities,
  ProviderSummary,
} from "@vela/shared";

import {
  MAX_INSTRUCTIONS,
  MAX_SCOPE,
  loadExperts,
} from "./expert-store";
import { listProviders } from "./model-db";
import { refreshCatalogFromRemote } from "./model-catalog";
import { completeOnce, type CompleteOnceOptions } from "./model-api";

/**
 * 专家 AI 配置：一次性补全生成「模型选型 + 角色指令改写」建议。
 * 只产建议、不落盘；写回由渲染层走 experts:save（含 expert-store 的严格校验）。
 * 解析层对脏输出有容错，但结构不对就抛中文错误，不猜半套配置。
 */

/** 单次补全：测试注入假实现用 */
export type CompleteFn = (prompt: string, options?: CompleteOnceOptions) => Promise<string>;

/** 建议生成的超时（推理模型偏慢，但仍是设置页的一次性调用） */
const AUTO_CONFIG_TIMEOUT_MS = 180_000;

/** 能力摘要：只保留对选型有用的字段，避免提示词被无关元数据撑爆 */
export interface ModelCapabilitySummary {
  reasoning?: boolean;
  vision?: boolean;
  toolCall?: boolean;
  media?: boolean;
  contextWindow?: number;
  reasoningEfforts?: string[];
}

export interface ModelMatrixItem {
  providerId: string;
  providerName: string;
  modelId: string;
  modelName: string;
  capabilities: ModelCapabilitySummary;
}

function summarizeCapabilities(capabilities: ModelCapabilities | undefined): ModelCapabilitySummary {
  if (!capabilities) {
    return {};
  }
  const summary: ModelCapabilitySummary = {};
  if (capabilities.reasoning) {
    summary.reasoning = true;
  }
  if (capabilities.vision) {
    summary.vision = true;
  }
  if (capabilities.toolCall) {
    summary.toolCall = true;
  }
  if (capabilities.media) {
    summary.media = true;
  }
  if (typeof capabilities.contextWindow === "number") {
    summary.contextWindow = capabilities.contextWindow;
  }
  if (capabilities.reasoningEfforts?.length) {
    summary.reasoningEfforts = [...capabilities.reasoningEfforts];
  }
  return summary;
}

/** 已启用供应商 × 已启用模型 + 能力摘要；执行前 best-effort 刷新目录（失败忽略） */
export async function collectModelMatrix(): Promise<ModelMatrixItem[]> {
  try {
    await refreshCatalogFromRemote();
  } catch {
    // 目录刷新失败不影响建议生成：本地已有能力数据照用
  }
  const providers: ProviderSummary[] = await listProviders();
  const items: ModelMatrixItem[] = [];
  for (const provider of providers) {
    if (!provider.enabled) {
      continue;
    }
    for (const model of provider.models) {
      if (!model.enabled) {
        continue;
      }
      items.push({
        providerId: provider.id,
        providerName: provider.name || provider.id,
        modelId: model.id,
        modelName: model.name || model.id,
        capabilities: summarizeCapabilities(model.capabilities),
      });
    }
  }
  return items;
}

function modelKey(providerId: string, modelId: string): string {
  return `${providerId}\u0000${modelId}`;
}

function describeCapabilities(caps: ModelCapabilitySummary): string {
  const parts: string[] = [];
  if (caps.reasoning) {
    parts.push("推理");
  }
  if (caps.toolCall) {
    parts.push("工具调用");
  }
  if (caps.vision) {
    parts.push("读图");
  }
  if (caps.media) {
    parts.push("媒体输入");
  }
  if (caps.contextWindow) {
    parts.push(`上下文 ${caps.contextWindow}`);
  }
  if (caps.reasoningEfforts?.length) {
    parts.push(`推理档位 ${caps.reasoningEfforts.join("/")}`);
  }
  return parts.join("、");
}

function buildMatrixText(matrix: readonly ModelMatrixItem[]): string {
  return matrix
    .map((item) => {
      const caps = describeCapabilities(item.capabilities);
      return `- ${item.providerName} / ${item.modelName}（providerId=${item.providerId}，modelId=${item.modelId}）${
        caps ? ` 能力：${caps}` : ""
      }`;
    })
    .join("\n");
}

/** 自动配置提示词：选模型 + 改写角色指令 + 必要时微调适用任务，输出严格 JSON 数组 */
export function buildAutoConfigPrompt(
  experts: readonly ExpertProfile[],
  matrix: readonly ModelMatrixItem[],
): string {
  const expertBlocks = experts.map((expert) =>
    [
      `## id=${expert.id} name=${expert.name}`,
      `适用任务：${expert.scope || "（未填）"}`,
      `角色指令：${expert.instructions || "（未填）"}`,
      `当前模型：${expert.model ? `${expert.model.providerId}/${expert.model.modelId}` : "null（继承会话模型）"}`,
    ].join("\n"),
  );
  return [
    "为下列「专家」挑选执行模型并改写角色指令。专家是主 Agent 派发子任务时使用的角色预设，子 Agent 会继承会话的工具与权限，不能扩大访问范围。",
    "",
    "# 可用模型（只能从这里选，也可以用 null 表示继承会话模型）",
    buildMatrixText(matrix),
    "",
    "# 现有专家",
    expertBlocks.join("\n\n"),
    "",
    "# 要求",
    "1. 为每位专家从「可用模型」里挑最擅长其职责的模型；没有明显优势、或想跟随会话默认模型时输出 null（继承会话模型）。",
    "2. 重写角色指令（instructions）：面向真实开发任务，保留原职责语义；写清职责边界、工作方式、交付物与不做什么；具体可执行，不要空话套话；不超过 3000 字。",
    "3. 仅在原「适用任务」表述不准时微调 scope（不超过 120 字，保持原意）；不需要改就省略 scope 字段。",
    "4. 每位专家输出一项，id 必须与输入完全一致，不要增减项。",
    "",
    "# 输出格式（只输出 JSON 数组本身，不要解释、不要代码块围栏）",
    "每项字段：",
    '- id: string，专家 id',
    '- model: {"providerId":"...","modelId":"..."} 或 null（null = 继承会话模型）',
    '- instructions: string，改写后的角色指令',
    '- scope: string，可选，仅在需要修改适用任务时输出',
    "",
    "示例：",
    '[{"id":"expert-1","model":null,"instructions":"……","scope":"页面与组件实现、样式还原"}]',
  ].join("\n");
}

/** 单专家提示词优化：只改写角色指令，输出 JSON 对象 */
export function buildOptimizePrompt(expert: ExpertProfile): string {
  return [
    "优化下面这位「专家」的角色指令。专家是主 Agent 派发子任务时使用的角色预设，子 Agent 会继承会话的工具与权限，不能扩大访问范围。",
    "",
    `专家名：${expert.name}`,
    `适用任务：${expert.scope || "（未填）"}`,
    `现有角色指令：${expert.instructions || "（未填）"}`,
    "",
    "# 要求",
    "1. 保留原职责语义与适用范围，面向真实开发任务改写：写清职责边界、工作方式、交付物与不做什么；具体可执行，不要空话套话。",
    "2. 不要改专家名，不要新增与原职责无关的内容，不要输出其它字段。",
    "3. 不超过 3000 字。",
    "",
    "# 输出格式（只输出 JSON 对象本身，不要解释、不要代码块围栏）",
    '{"instructions":"改写后的角色指令"}',
  ].join("\n");
}

function stripFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```[a-zA-Z]*\s*/, "")
    .replace(/\s*```$/, "")
    .trim();
}

/** 从模型输出里取 JSON 值（容忍代码块围栏与前后解释文字）；取不到抛中文错误 */
function extractJsonValue(raw: string): unknown {
  const unfenced = stripFences(raw);
  for (const candidate of [unfenced, raw.trim()]) {
    if (!candidate) {
      continue;
    }
    try {
      return JSON.parse(candidate);
    } catch {
      // 退而求其次：截取括号片段
    }
  }
  const arrayStart = unfenced.indexOf("[");
  const arrayEnd = unfenced.lastIndexOf("]");
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    try {
      return JSON.parse(unfenced.slice(arrayStart, arrayEnd + 1));
    } catch {
      // 继续尝试对象片段
    }
  }
  const objectStart = unfenced.indexOf("{");
  const objectEnd = unfenced.lastIndexOf("}");
  if (objectStart >= 0 && objectEnd > objectStart) {
    try {
      return JSON.parse(unfenced.slice(objectStart, objectEnd + 1));
    } catch {
      // 全部失败
    }
  }
  throw new Error("模型返回的不是合法 JSON，无法解析结果");
}

/** 自动配置输出解析：取 JSON 数组（容错 {"experts":[...]} 之类的包装）；结构不对抛中文错误 */
export function parseSuggestionsJson(raw: string): unknown[] {
  const value = extractJsonValue(raw);
  if (Array.isArray(value)) {
    return value;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      if (Array.isArray(item)) {
        return item;
      }
    }
  }
  throw new Error("模型返回的不是 JSON 数组，无法解析配置建议");
}

/** 单专家优化输出解析：优先取 {"instructions":"..."}，模型没按 JSON 输出时把正文当指令 */
export function parseOptimizedInstructions(raw: string): string {
  try {
    const value = extractJsonValue(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const instructions = (value as { instructions?: unknown }).instructions;
      if (typeof instructions === "string" && instructions.trim()) {
        return instructions.trim();
      }
    }
  } catch {
    // 不是 JSON：按正文处理
  }
  const fallback = stripFences(raw);
  if (fallback) {
    return fallback;
  }
  throw new Error("模型未返回可解析的角色指令");
}

/**
 * 建议对齐本地专家：
 * - id 对不上本地专家的项丢弃（不新增、不改名）；
 * - instructions 为空的项丢弃；
 * - model 建议不在矩阵里时丢弃该建议、保留原模型（不把不存在的模型写进配置）；
 * - model 显式 null 表示改为继承会话模型；字段缺省表示模型不变。
 */
export function alignSuggestions(
  parsed: readonly unknown[],
  experts: readonly ExpertProfile[],
  matrix: readonly ModelMatrixItem[],
): ExpertAiSuggestion[] {
  const byId = new Map(experts.map((expert) => [expert.id, expert]));
  const available = new Set(matrix.map((item) => modelKey(item.providerId, item.modelId)));
  const suggestions: ExpertAiSuggestion[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const raw = item as {
      id?: unknown;
      model?: unknown;
      instructions?: unknown;
      scope?: unknown;
    };
    if (typeof raw.id !== "string") {
      continue;
    }
    const expert = byId.get(raw.id.trim());
    if (!expert) {
      continue;
    }
    const instructions = typeof raw.instructions === "string" ? raw.instructions.trim() : "";
    if (!instructions) {
      continue;
    }
    let model: ExpertAiSuggestion["model"] = expert.model ?? null;
    if (raw.model === null) {
      model = null;
    } else if (raw.model && typeof raw.model === "object") {
      const ref = raw.model as { providerId?: unknown; modelId?: unknown };
      if (typeof ref.providerId === "string" && typeof ref.modelId === "string") {
        const key = modelKey(ref.providerId.trim(), ref.modelId.trim());
        if (available.has(key)) {
          model = { providerId: ref.providerId.trim(), modelId: ref.modelId.trim() };
        }
      }
    }
    const scope = typeof raw.scope === "string" ? raw.scope.trim() : "";
    suggestions.push({
      id: expert.id,
      name: expert.name,
      model,
      instructions,
      ...(scope ? { scope } : {}),
    });
  }
  return suggestions;
}

function assertGeneratedLimits(suggestions: readonly ExpertAiSuggestion[]): void {
  for (const item of suggestions) {
    if (item.instructions.length > MAX_INSTRUCTIONS) {
      throw new Error(`「${item.name}」的优化后角色指令超过 ${MAX_INSTRUCTIONS} 字，请重试`);
    }
    if (item.scope && item.scope.length > MAX_SCOPE) {
      throw new Error(`「${item.name}」的优化后适用任务超过 ${MAX_SCOPE} 字，请重试`);
    }
  }
}

/**
 * AI 自动配置：读全部专家 + 模型矩阵，让执行模型为每个专家选模型并改写角色指令。
 * 返回建议清单（不落盘）；模型建议不在矩阵里时保留原模型。
 */
export async function autoConfigureExperts(
  input: { target: ExpertAiTarget },
  complete: CompleteFn = completeOnce,
): Promise<ExpertAiSuggestion[]> {
  const [experts, matrix] = await Promise.all([loadExperts(), collectModelMatrix()]);
  if (!experts.length) {
    throw new Error("还没有专家，请先添加专家再使用 AI 自动配置");
  }
  if (!matrix.length) {
    throw new Error("没有可用的已启用模型，无法生成配置建议");
  }
  const text = await complete(buildAutoConfigPrompt(experts, matrix), {
    providerId: input.target.providerId,
    modelId: input.target.modelId,
    jsonObject: true,
    finalTextOnly: true,
    timeoutMs: AUTO_CONFIG_TIMEOUT_MS,
  });
  const suggestions = alignSuggestions(parseSuggestionsJson(text), experts, matrix);
  if (!suggestions.length) {
    throw new Error("模型没有给出可用的配置建议，请重试");
  }
  assertGeneratedLimits(suggestions);
  return suggestions;
}

/** 单专家角色指令优化：返回改写后的 instructions（不落盘） */
export async function optimizeExpertPrompt(
  input: { expertId: string; target: ExpertAiTarget },
  complete: CompleteFn = completeOnce,
): Promise<ExpertAiOptimizedPrompt> {
  const experts = await loadExperts();
  const expert = experts.find((item) => item.id === input.expertId);
  if (!expert) {
    throw new Error("专家不存在或已删除");
  }
  const text = await complete(buildOptimizePrompt(expert), {
    providerId: input.target.providerId,
    modelId: input.target.modelId,
    jsonObject: true,
    finalTextOnly: true,
    timeoutMs: AUTO_CONFIG_TIMEOUT_MS,
  });
  const instructions = parseOptimizedInstructions(text);
  if (instructions.length > MAX_INSTRUCTIONS) {
    throw new Error(`「${expert.name}」的优化后角色指令超过 ${MAX_INSTRUCTIONS} 字，请重试`);
  }
  return { instructions };
}
