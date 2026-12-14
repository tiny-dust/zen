import { httpFetch, networkErrorMessage } from "./http-fetch";
import { extractChatText } from "./model-api-transform";
import { CODEX_API_BASE_URL, resolveChatGptCredentials } from "./chatgpt-auth";
import { resolveCodexClientVersion } from "./codex-client-version";
import type { ChatGptAuthProfile } from "./chatgpt-auth";
import { inspectModelCapabilities, mergeApiModelCapabilities, parseApiModelCapabilities, resolveModelCapabilities } from "./model-capabilities";
import {
  getSelection,
  CHATGPT_PROVIDER_BASE_URL,
  listProviders,
  loadProviderApiKey,
  loadProviderUserAgent,
  normalizeBaseUrl,
  resolveAnthropicModelsUrl,
  resolveOpenAiModelsUrl,
  sanitizeUserAgent,
} from "./model-db";

import type {
  FetchModelsResult,
  ModelCapabilities,
  ProviderProtocol,
  ProviderSummary,
} from "@vela/shared";

const DEFAULT_UA = "zen-desktop";

/** 补全类小任务（commit message 等）的超时：reasoning 模型响应慢，默认 20s 会偶发中断 */
const COMPLETION_TIMEOUT_MS = 60_000;
/** reasoning 模型的最小补全预算：思考会先消耗 token，预算太小会只输出思考内容 */
const REASONING_MIN_TOKENS = 4096;

/** 推理档位从低到高；供补全类任务降到最低档（规划分组不需要深度思考） */
const EFFORT_TIERS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** 从模型支持的推理档位里取最低档；不支持或列表为空返回 undefined（不传参） */
export function lowestReasoningEffort(efforts?: string[]): string | undefined {
  const available = (efforts ?? []).filter((item) => EFFORT_TIERS.includes(item));
  if (!available.length) {
    return undefined;
  }
  return available.sort((a, b) => EFFORT_TIERS.indexOf(a) - EFFORT_TIERS.indexOf(b))[0];
}

/** 从 HTTP 错误响应体里取供应商给的错误消息，取不到退回状态码 */
function httpErrorMessage(status: number, bodyText: string): string {
  let data: unknown = null;
  try {
    data = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    data = { raw: bodyText };
  }
  const record = data as { error?: { message?: string } | string; message?: string } | null;
  if (typeof record?.error === "string") {
    return record.error;
  }
  return record?.error?.message ?? record?.message ?? `HTTP ${status}`;
}

/**
 * HTTP 非 2xx 的错误：消息给用户看，状态码挂在 error.status 上给调用方判断。
 * 供应商的 message 往往只有一句「rate limit exceeded」，不带上状态码调用方只能猜。
 */
function httpStatusError(status: number, bodyText: string): Error {
  const error = new Error(httpErrorMessage(status, bodyText)) as Error & { status?: number };
  error.status = status;
  return error;
}

async function fetchJson(url: string, init: RequestInit, timeoutMs = 20_000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await httpFetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(
          `请求超时（${Math.round(timeoutMs / 1000)} 秒）：服务未响应或网络异常，请稍后重试`,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("ByteString")) {
        throw new Error(
          "请求头含非法字符（如中文 User-Agent）。请到设置中改为纯 ASCII 后重试。",
        );
      }
      throw new Error(networkErrorMessage(error), { cause: error });
    }
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    if (!response.ok) {
      throw httpStatusError(response.status, text);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function firstString(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

/** 条目 ID 字段别名：id 为主，部分兼容实现用 model / model_id / name */
function pickModelId(item: Record<string, unknown>): string {
  return firstString(item, ["id", "model", "model_id", "name"]);
}

/** 展示名别名：display_name / name / model_name */
function pickModelName(item: Record<string, unknown>): string {
  return firstString(item, ["display_name", "name", "model_name"]);
}

function mapOpenAiModels(data: unknown): FetchModelsResult {
  const payload = data as { data?: Array<Record<string, unknown>> };
  const list = Array.isArray(payload?.data) ? payload.data : [];
  const models = list
    .map((item) => {
      const id = pickModelId(item);
      if (!id) {
        return null;
      }
      return {
        id,
        name: pickModelName(item) || id,
        capabilities: mergeApiModelCapabilities(id, item),
      };
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  return { models, fetchedAt: Date.now() };
}

/** ChatGPT 方案的账号目录使用 models/slug/visibility，而非公开 API 的 data/id。 */
export function mapChatGptModels(data: unknown): FetchModelsResult {
  if (!data || typeof data !== "object" || !("models" in data) || !Array.isArray(data.models)) {
    throw new Error("ChatGPT 模型目录格式无效");
  }
  const models: FetchModelsResult["models"] = [];
  for (const raw of data.models) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("ChatGPT 模型目录条目格式无效");
    }
    const item = raw as Record<string, unknown>;
    if (typeof item.visibility !== "string") throw new Error("ChatGPT 模型目录缺少可见性");
    if (item.visibility !== "list") continue;
    const id = firstString(item, ["slug"]);
    // 畸形目录不能当成空目录入库，否则会删除用户已有的账号模型。
    if (!id) throw new Error("ChatGPT 模型目录缺少模型 ID");
    const explicit = parseApiModelCapabilities(item);
    models.push({
      id,
      name: firstString(item, ["display_name"]) || id,
      // 账号目录未声明视觉时不从模型名称猜测，避免给纯代码模型发送图片。
      capabilities: { ...mergeApiModelCapabilities(id, item), vision: explicit.vision },
    });
  }
  return { models, fetchedAt: Date.now() };
}

function mapAnthropicModels(data: unknown): FetchModelsResult {
  const payload = data as { data?: Array<Record<string, unknown>> };
  const list = Array.isArray(payload?.data) ? payload.data : [];
  const models = list
    .map((item) => {
      const id = pickModelId(item);
      if (!id) {
        return null;
      }
      return {
        id,
        name: pickModelName(item) || id,
        capabilities: mergeApiModelCapabilities(id, item),
      };
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  return { models, fetchedAt: Date.now() };
}

export async function fetchModelsByCredentials(input: {
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  userAgent?: string;
}): Promise<FetchModelsResult> {
  const protocol = input.protocol;
  const userAgent = sanitizeUserAgent(input.userAgent) || DEFAULT_UA;

  if (protocol === "anthropic-messages") {
    const url = resolveAnthropicModelsUrl(input.baseUrl);
    const data = await fetchJson(url, {
      method: "GET",
      headers: {
        "x-api-key": input.apiKey,
        "anthropic-version": "2023-06-01",
        Accept: "application/json",
        "User-Agent": userAgent,
      },
    });
    return mapAnthropicModels(data);
  }

  const url = resolveOpenAiModelsUrl(input.baseUrl);
  const data = await fetchJson(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      Accept: "application/json",
      "User-Agent": userAgent,
    },
  });
  return mapOpenAiModels(data);
}

export async function fetchModelsFromProvider(provider: ProviderSummary): Promise<FetchModelsResult> {
  if (provider.authMode === "chatgpt-oauth") {
    const credentials = await resolveChatGptCredentials(provider.id);
    const codex = credentials.profile === "codex";
    // Codex 账号的模型目录挂在 ChatGPT 后端，需要附带客户端版本
    const url = codex
      ? `${CODEX_API_BASE_URL}/models?client_version=${encodeURIComponent(await resolveCodexClientVersion())}`
      : `${CHATGPT_PROVIDER_BASE_URL}/models`;
    const data = await fetchJson(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${credentials.accessToken}`,
        Accept: "application/json",
        ...(codex ? codexAccountHeaders(credentials.accountId) : {}),
      },
    });
    return mapChatGptModels(data);
  }
  const apiKey = await loadProviderApiKey(provider.id);
  const userAgent = (await loadProviderUserAgent(provider.id)) || provider.userAgent;
  return fetchModelsByCredentials({
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    apiKey,
    userAgent,
  });
}

export async function inspectRemoteModel(
  providerId: string,
  modelId: string,
): Promise<ModelCapabilities> {
  const selection = await getSelection();
  void selection;
  return resolveModelCapabilities(modelId);
}

function chatUrl(baseUrl: string, protocol: ProviderProtocol): string {
  const base = normalizeBaseUrl(baseUrl);
  const path = protocol === "anthropic-messages"
    ? "/messages"
    : protocol === "openai-responses" ? "/responses" : "/chat/completions";
  if (/\/v\d+$/.test(base)) {
    return `${base}${path}`;
  }
  return `${base}/v1${path}`;
}

/**
 * Codex 账号模式的请求头：账号 id 决定扣哪个 ChatGPT 账号的额度，
 * originator 让后端识别请求来自 Codex 客户端。
 */
function codexAccountHeaders(accountId?: string): Record<string, string> {
  return {
    originator: "codex_cli_rs",
    ...(accountId ? { "ChatGPT-Account-ID": accountId } : {}),
  };
}

/**
 * ChatGPT 授权的实际请求目标：Codex 账号走 ChatGPT 后端（需账号头），
 * Zen 自注册账号走公开 API。补全与 Agent 运行必须共用这一处判断。
 */
export function chatGptRequestTarget(credentials: {
  profile: ChatGptAuthProfile;
  accountId?: string;
}): { baseUrl: string; headers: Record<string, string> } {
  if (credentials.profile === "codex") {
    return { baseUrl: CODEX_API_BASE_URL, headers: codexAccountHeaders(credentials.accountId) };
  }
  return { baseUrl: CHATGPT_PROVIDER_BASE_URL, headers: {} };
}

/** 补全请求的公共准备：解析供应商/模型、密钥、UA、token 预算、推理档与请求头 */
async function resolveCompletion(options?: {
  maxTokens?: number;
  providerId?: string;
  modelId?: string;
  /** 推理档位："lowest" 自动取该模型支持的最低档；其余值按显式档位透传 */
  reasoningEffort?: string;
}): Promise<{
  provider: ProviderSummary;
  modelId: string;
  maxTokens: number;
  url: string;
  headers: Record<string, string>;
  effort?: string;
}> {
  const selection = await getSelection();
  const providerId = options?.providerId || selection.providerId;
  const modelId = options?.modelId || selection.modelId;
  if (!providerId || !modelId) {
    throw new Error("未配置模型，无法生成");
  }
  const provider = (await listProviders()).find((item) => item.id === providerId);
  if (!provider) {
    throw new Error("未配置模型，无法生成");
  }
  const protocol = provider.authMode === "chatgpt-oauth" ? "openai-responses" : provider.protocol;
  // ChatGPT 方案登录：access_token 当 API Key 用（Bearer）；
  // 其余供应商走静态 API Key
  let apiKey: string;
  let target: { baseUrl: string; headers: Record<string, string> } | null = null;
  if (provider.authMode === "chatgpt-oauth") {
    const credentials = await resolveChatGptCredentials(provider.id);
    apiKey = credentials.accessToken;
    target = chatGptRequestTarget(credentials);
  } else {
    apiKey = await loadProviderApiKey(provider.id);
  }
  const userAgent =
    sanitizeUserAgent((await loadProviderUserAgent(provider.id)) || provider.userAgent) ||
    DEFAULT_UA;
  // reasoning 模型会先耗大量 token 思考；预算太小会导致 content 为空、只剩思考内容。
  // 能力优先读 DB 记录（自定义中转模型名如 27GX3RXP/glm-5.3 只有 DB 才有推理档列表）
  const caps =
    provider.models.find((item) => item.id === modelId)?.capabilities ??
    inspectModelCapabilities(modelId);
  let maxTokens = options?.maxTokens ?? (caps.reasoning ? 4096 : 512);
  if (caps.reasoning) {
    maxTokens = Math.max(maxTokens, 4096);
  }
  const effort =
    options?.reasoningEffort === "lowest"
      ? lowestReasoningEffort(
          modelId === "gpt-6-sol"
            ? caps.reasoningEfforts?.filter((item) => item !== "minimal")
            : caps.reasoningEfforts,
        )
      : options?.reasoningEffort;
  const headers: Record<string, string> =
    protocol === "anthropic-messages"
      ? {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "User-Agent": userAgent,
        }
      : {
          "content-type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": userAgent,
          ...(target?.headers ?? {}),
        };
  return {
    provider: { ...provider, protocol },
    modelId,
    maxTokens,
    // ChatGPT 授权按来源选端点（Codex 后端不带 /v1 前缀），其余供应商用自身 baseUrl
    url: target
      ? `${target.baseUrl}/responses`
      : chatUrl(provider.baseUrl, protocol),
    headers,
    effort,
  };
}

/** 补全目标的日志标识：只有供应商名与模型 id，不含 baseUrl、密钥与提示词 */
export interface CompletionTargetSummary {
  providerId: string;
  providerName: string;
  modelId: string;
}

/**
 * 读补全目标（与 completeOnce 用的是同一份解析规则），只给失败日志定位用。
 *
 * 传入 override 时必须回报**实际使用的**目标：覆盖的供应商已被移除就返回 null，
 * 不能退回去报全局默认，否则日志会指向一个根本没被调用的模型。
 * 未配置模型或供应商已被移除时返回 null；调用方不能因此改变失败原因码。
 */
export async function describeCompletionTarget(
  override?: { providerId?: string; modelId?: string } | null,
): Promise<CompletionTargetSummary | null> {
  const selection = await getSelection();
  const providerId = override?.providerId || selection.providerId;
  const modelId = override?.modelId || selection.modelId;
  if (!providerId || !modelId) {
    return null;
  }
  const provider = override?.providerId
    ? (await listProviders()).find((item) => item.id === providerId)
    : selection.provider;
  if (!provider) {
    return null;
  }
  return { providerId: provider.id, providerName: provider.name || provider.id, modelId };
}

/** Responses SSE：必须读到 response.completed / response.incomplete，不能把传输中断当成功。 */
/** 单次补全的 token 用量：与 agent 流事件的 usage 字段同义 */
export interface CompletionUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

/**
 * 归一化结束原因，只保留调用方能判断的含义：
 * - `length`：输出被预算截断（供应商写法 max_tokens / max_output_tokens 一并折算）；
 * - `stop`：正常结束（end_turn / stop_sequence / completed 一并折算）；
 * - 其它原值透传；取不到返回 undefined，不造假。
 */
export function normalizeFinishReason(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  const value = raw.trim();
  if (value === "length" || value === "max_tokens" || value === "max_output_tokens") {
    return "length";
  }
  if (value === "stop" || value === "end_turn" || value === "stop_sequence" || value === "completed") {
    return "stop";
  }
  return value;
}

async function streamResponsesText(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ text: string; usage?: CompletionUsage; finishReason?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await httpFetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, store: false, stream: true }),
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(
          `请求超时（${Math.round(timeoutMs / 1000)} 秒）：模型未响应，请稍后重试`,
        );
      }
      throw new Error(networkErrorMessage(error), { cause: error });
    }
    if (!response.ok) throw httpStatusError(response.status, await response.text());
    if (!response.body) throw new Error("模型未返回响应流");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let output = "";
    let completed = false;
    let terminal = false;
    let completionUsage: CompletionUsage | undefined;
    /** completed=stop；incomplete=截断/内容过滤等（原因交给调用方判断能否抢救） */
    let completedStatus: string | undefined;
    let incompleteReason: string | undefined;
    /** 两个终止事件都会带 usage，统一在这里收，避免重复代码 */
    const captureUsage = (response: {
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
      };
    } | undefined) => {
      const usage = response?.usage;
      if (usage && typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number") {
        completionUsage = {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          ...(typeof usage.input_tokens_details?.cached_tokens === "number"
            ? { cachedInputTokens: usage.input_tokens_details.cached_tokens }
            : {}),
        };
      }
    };
    while (true) {
      const { value, done } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      pending = pending.replace(/\r\n/g, "\n");
      let end = pending.indexOf("\n\n");
      while (end >= 0) {
        const block = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const data = block.split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data && data !== "[DONE]") {
          let event: unknown;
          try { event = JSON.parse(data); } catch { event = null; }
          const item = event as {
            type?: string;
            delta?: string;
            response?: {
              status?: string;
              incomplete_details?: { reason?: string };
              error?: { message?: string; code?: string };
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                input_tokens_details?: { cached_tokens?: number };
              };
            };
          } | null;
          if (item?.type === "response.output_text.delta" && typeof item.delta === "string") output += item.delta;
          if (item?.type === "response.completed") {
            completed = true;
            terminal = true;
            completedStatus = item.response?.status ?? "completed";
            captureUsage(item.response);
          }
          if (item?.type === "response.incomplete") {
            // 预算耗尽（max_output_tokens）等：流正常终止但输出不完整。
            // 不当协议错误整批失败——把原因带出去，调用方决定重试或抢救已完成部分。
            completed = true;
            terminal = true;
            incompleteReason = item.response?.incomplete_details?.reason ?? "incomplete";
            captureUsage(item.response);
          }
          if (item?.type === "response.failed") {
            throw new Error(item.response?.error?.message || item.response?.error?.code || "模型响应未完成");
          }
        }
        end = pending.indexOf("\n\n");
      }
      if (done || terminal) break;
    }
    if (!completed) throw new Error("模型响应流中断，未收到完成事件");
    const finishReason = normalizeFinishReason(incompleteReason ?? completedStatus);
    if (!output.trim()) {
      throw new Error(
        incompleteReason
          ? `模型响应未完成（${incompleteReason}）：未返回文本内容`
          : "模型未返回文本内容",
      );
    }
    return {
      text: output.trim(),
      ...(completionUsage ? { usage: completionUsage } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）：模型响应未完成`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 单次补全：commit 信息等小任务用；走当前选中的供应商与模型 */
export interface CompleteOnceOptions {
  maxTokens?: number;
  system?: string;
  timeoutMs?: number;
  providerId?: string;
  modelId?: string;
  /** 推理档位："lowest" 自动取该模型支持的最低档；其余值按显式档位透传 */
  reasoningEffort?: string;
  /**
   * 要求结构化 JSON 输出：仅 openai 兼容 chat/completions 会带上
   * `response_format: { type: "json_object" }`；协议不支持时静默跳过（不发探测请求）。
   */
  jsonObject?: boolean;
  /**
   * 只要最终正文：正文为空时**不**退回 reasoning_content。
   * 需要按固定格式解析的调用（任务整理）必须开启，否则思考过程会被当成结果。
   */
  finalTextOnly?: boolean;
}

/** 单次补全的返回：正文 + 用量 + 结束原因 */
export interface CompleteOnceResult {
  text: string;
  usage?: CompletionUsage;
  /** 归一化后的结束原因（stop / length / 其它原值）；协议不提供时为 undefined */
  finishReason?: string;
}

export async function completeOnce(
  prompt: string,
  options?: CompleteOnceOptions,
): Promise<string> {
  return (await completeOnceWithUsage(prompt, options)).text;
}

/** 与 completeOnce 相同，但把供应商上报的 token 用量与结束原因带出来（旁路调用记 usage / 判截断用） */
export async function completeOnceWithUsage(
  prompt: string,
  options?: CompleteOnceOptions,
): Promise<CompleteOnceResult> {
  const { provider, modelId, maxTokens, url, headers, effort } = await resolveCompletion(options);
  // 补全（尤其推理模型）远慢于列表类请求，默认放宽到 120s。
  const timeoutMs = options?.timeoutMs ?? 120_000;

  if (provider.protocol === "openai-responses") {
    return streamResponsesText(url, headers, {
      model: modelId,
      input: [{ role: "user", content: prompt }],
      ...(options?.system ? { instructions: options.system } : {}),
      ...(effort ? { reasoning: { effort } } : {}),
      ...(provider.authMode === "chatgpt-oauth" ? {} : { max_output_tokens: maxTokens }),
    }, timeoutMs);
  }

  if (provider.protocol === "anthropic-messages") {
    const data = await fetchJson(
      url,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: modelId,
          max_tokens: maxTokens,
          ...(options?.system ? { system: options.system } : {}),
          messages: [{ role: "user", content: prompt }],
        }),
      },
      timeoutMs,
    );
    const payload = data as {
      content?: Array<{ type?: string; text?: string }>;
      /** end_turn / max_tokens / stop_sequence；max_tokens 归一化为 length */
      stop_reason?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
      };
    };
    const text = (payload.content ?? [])
      .filter((block) => block.type === "text" || typeof block?.text === "string")
      .map((block) => block.text ?? "")
      .join("")
      .trim();
    if (!text) {
      throw new Error("模型未返回文本内容");
    }
    const usage = payload.usage;
    const finishReason = normalizeFinishReason(payload.stop_reason);
    return {
      text,
      ...(finishReason ? { finishReason } : {}),
      ...(usage && typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number"
        ? {
            usage: {
              inputTokens: usage.input_tokens,
              outputTokens: usage.output_tokens,
              ...(typeof usage.cache_read_input_tokens === "number"
                ? { cachedInputTokens: usage.cache_read_input_tokens }
                : {}),
            },
          }
        : {}),
    };
  }

  const data = await fetchJson(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: modelId,
        max_tokens: maxTokens,
        stream: false,
        ...(effort ? { reasoning_effort: effort } : {}),
        // 只有 openai 兼容 chat/completions 认这个字段；anthropic / responses 分支在上面直接返回
        ...(options?.jsonObject ? { response_format: { type: "json_object" } } : {}),
        messages: options?.system
          ? [
              { role: "system", content: options.system },
              { role: "user", content: prompt },
            ]
          : [{ role: "user", content: prompt }],
      }),
    },
    timeoutMs,
  );
  // finalTextOnly：不拿 reasoning_content 当正文（思考内容不是结果，解析不了固定格式）
  const text = extractChatText(data, {
    includeReasoningFallback: options?.finalTextOnly !== true,
  });
  const choice = (data as {
    choices?: Array<{
      finish_reason?: string;
      message?: { reasoning_content?: string };
    }>;
  })?.choices?.[0];
  const finishReason = normalizeFinishReason(choice?.finish_reason);
  const chatUsage = (data as {
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  })?.usage;
  if (!text) {
    // 推理模型把 max_tokens 全部耗在 reasoning 上时 content 为空（实测 glm/o 系）：
    // 带上模型名与原因，调用方 toast/错误提示能直接定位到模型
    const reasoningBurned =
      choice?.finish_reason === "length" || Boolean(choice?.message?.reasoning_content);
    throw new Error(
      reasoningBurned
        ? `模型 ${modelId} 未返回文本内容（输出预算被推理过程耗尽，请换非推理模型或调低思考强度）`
        : `模型 ${modelId} 未返回文本内容`,
    );
  }
  return {
    text,
    ...(finishReason ? { finishReason } : {}),
    ...(chatUsage && typeof chatUsage.prompt_tokens === "number" && typeof chatUsage.completion_tokens === "number"
      ? {
          usage: {
            inputTokens: chatUsage.prompt_tokens,
            outputTokens: chatUsage.completion_tokens,
            ...(typeof chatUsage.prompt_tokens_details?.cached_tokens === "number"
              ? { cachedInputTokens: chatUsage.prompt_tokens_details.cached_tokens }
              : {}),
          },
        }
      : {}),
  };
}

export { normalizeBaseUrl };

/** 视觉补全的图片输入：base64 裸数据 + MIME（png/jpg/jpeg/webp/gif） */
export interface VisionImage {
  name: string;
  mediaType: string;
  base64: string;
}

/**
 * 单次视觉补全：把图片交给具备视觉能力的模型，返回文字描述。
 * 供「当前模型不支持多模态」时的图片预分析兜底，走指定供应商与模型。
 */
export async function completeVisionOnce(
  images: VisionImage[],
  prompt: string,
  options?: { providerId?: string; modelId?: string; timeoutMs?: number; maxTokens?: number },
): Promise<string> {
  if (!images.length) {
    throw new Error("没有可分析的图片");
  }
  const { provider, modelId, maxTokens, url, headers } = await resolveCompletion({
    maxTokens: options?.maxTokens ?? 1024,
    providerId: options?.providerId,
    modelId: options?.modelId,
  });
  const timeoutMs = options?.timeoutMs ?? 120_000;

  if (provider.protocol === "openai-responses") {
    return (await streamResponsesText(url, headers, {
      model: modelId,
      input: [{
        role: "user",
        content: [
          { type: "input_text", text: prompt },
          ...images.map((image) => ({
            type: "input_image",
            image_url: `data:${image.mediaType};base64,${image.base64}`,
          })),
        ],
      }],
      ...(provider.authMode === "chatgpt-oauth" ? {} : { max_output_tokens: maxTokens }),
    }, timeoutMs)).text;
  }

  const content =
    provider.protocol === "anthropic-messages"
      ? [
          ...images.map((image) => ({
            type: "image",
            source: { type: "base64", media_type: image.mediaType, data: image.base64 },
          })),
          { type: "text", text: prompt },
        ]
      : [
          { type: "text", text: prompt },
          ...images.map((image) => ({
            type: "image_url",
            image_url: { url: `data:${image.mediaType};base64,${image.base64}` },
          })),
        ];

  const data = await fetchJson(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: modelId,
        max_tokens: maxTokens,
        messages: [{ role: "user", content }],
      }),
    },
    timeoutMs,
  );

  if (provider.protocol === "anthropic-messages") {
    const payload = data as { content?: Array<{ type?: string; text?: string }> };
    const text = (payload.content ?? [])
      .filter((block) => block.type === "text" || typeof block?.text === "string")
      .map((block) => block.text ?? "")
      .join("")
      .trim();
    if (!text) {
      throw new Error("模型未返回图片描述");
    }
    return text;
  }

  const text = extractChatText(data);
  if (!text) {
    throw new Error("模型未返回图片描述");
  }
  return text;
}
