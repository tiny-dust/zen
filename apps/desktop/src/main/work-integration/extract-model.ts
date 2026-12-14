import type { WorkExtractModelCheckResult } from "@vela/shared";
import { normalizeWorkExtractModel } from "@vela/shared";

import { completeOnce, describeCompletionTarget } from "../model-api";
import { classifyExtractFailure } from "./collector";
import { readWorkIntegrationSettings } from "./settings";

/**
 * 「整理用模型」连通性自检（用户点「测试」才跑，不在后台自动跑）。
 *
 * 只发一次极小补全：16 token 预算、20 秒超时；不回传响应正文、提示词与凭据，
 * 只给结论 + 实际打到的供应商/模型，便于设置页直接显示「这个模型能不能用」。
 * 注意：推理模型的 token 预算会被 model-api 抬到自身下限（思考会先吃预算），
 * 这里只保证我们**请求**的是最小预算。
 */
const CHECK_MAX_TOKENS = 16;
const CHECK_TIMEOUT_MS = 20_000;

/** 固定探测提示词：不含任何用户材料 */
const CHECK_PROMPT = "ping";

/** 非法输入时回显用的标识：非字符串给空串，超长按上限截断 */
function identifierOf(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 200) : "";
}

/**
 * 校验某个「整理用模型」是否可用。
 *
 * - 传了 providerId/modelId：按传入值测（还没保存也能测）；
 * - 没传：测已保存的 extractModel，仍未设置时测全局默认补全模型；
 * - 非法输入（缺字段 / 超长 / 非字符串）：直接 ok:false + invalid_input，不发请求。
 */
export async function checkExtractModel(input?: {
  providerId?: unknown;
  modelId?: unknown;
}): Promise<WorkExtractModelCheckResult> {
  const explicit = input?.providerId !== undefined || input?.modelId !== undefined;
  const rawProvider = identifierOf(input?.providerId);
  const rawModel = identifierOf(input?.modelId);
  const current = readWorkIntegrationSettings().extractModel ?? null;
  const candidate = explicit ? normalizeWorkExtractModel(input) : current;

  if (explicit && !candidate) {
    return {
      ok: false,
      error: "invalid_input",
      provider: rawProvider,
      model: rawModel,
    };
  }

  // 日志/展示用的目标：覆盖时必须是覆盖值，不能退回去报全局默认
  let provider = candidate?.providerId ?? "";
  let model = candidate?.modelId ?? "";
  try {
    const described = await describeCompletionTarget(candidate);
    if (described) {
      provider = described.providerName;
      model = described.modelId;
    }
  } catch {
    // 读库失败不影响自检本身；下面仍按候选值展示
  }

  try {
    await completeOnce(CHECK_PROMPT, {
      maxTokens: CHECK_MAX_TOKENS,
      timeoutMs: CHECK_TIMEOUT_MS,
      ...(candidate ? { providerId: candidate.providerId, modelId: candidate.modelId } : {}),
    });
    return { ok: true, provider, model };
  } catch (error) {
    const failure = classifyExtractFailure(error);
    return {
      ok: false,
      error: failure.code,
      provider,
      model,
      ...(failure.status !== null ? { status: failure.status } : {}),
    };
  }
}
