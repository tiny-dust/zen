import { enumOf } from "../utils/enum";

export type ProviderProtocol = "openai-chat" | "openai-responses" | "anthropic-messages";

/**
 * 供应商认证模式：api-key（静态密钥）或 chatgpt-oauth（ChatGPT 账号 OAuth，
 * 访问/刷新令牌本地加密存储，运行前自动刷新）。
 */
export type ProviderAuthMode = "api-key" | "chatgpt-oauth";

/** Codex 账号的 Responses 端点前缀，供主进程鉴权和 Agent 会话路由共同使用。 */
export const CODEX_API_BASE_URL = "https://chatgpt.com/backend-api/codex";

export const ProviderProtocolEnum = enumOf({
  OpenAiChat: { value: "openai-chat" as ProviderProtocol, label: "OpenAI Chat Completions" },
  OpenAiResponses: {
    value: "openai-responses" as ProviderProtocol,
    label: "OpenAI Responses",
  },
  AnthropicMessages: {
    value: "anthropic-messages" as ProviderProtocol,
    label: "Anthropic Messages",
  },
});

export const PROVIDER_PROTOCOLS = ProviderProtocolEnum.options().map((item) => ({
  id: item.value as ProviderProtocol,
  label: item.label as string,
}));

export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const ReasoningEffortEnum = enumOf({
  Off: { value: "off" as ReasoningEffort, label: "关闭" },
  Minimal: { value: "minimal" as ReasoningEffort, label: "极低" },
  Low: { value: "low" as ReasoningEffort, label: "低" },
  Medium: { value: "medium" as ReasoningEffort, label: "中" },
  High: { value: "high" as ReasoningEffort, label: "高" },
  XHigh: { value: "xhigh" as ReasoningEffort, label: "极高" },
  Max: { value: "max" as ReasoningEffort, label: "最高" },
});

export const REASONING_EFFORTS = ReasoningEffortEnum.options().map((item) => ({
  id: item.value as ReasoningEffort,
  label: item.label as string,
}));

/** 模型级对话端点；auto 表示跟随供应商协议 */
export type ModelChatEndpoint = "auto" | ProviderProtocol;

export const MODEL_CHAT_ENDPOINTS: Array<{ id: ModelChatEndpoint; label: string }> = [
  { id: "auto", label: "自动" },
  ...PROVIDER_PROTOCOLS.map((item) => ({ id: item.id as ModelChatEndpoint, label: item.label })),
];

export type CapabilitySource = "catalog" | "api" | "heuristic" | "manual";

export const CapabilitySourceEnum = enumOf({
  Catalog: { value: "catalog" as CapabilitySource, label: "目录" },
  Api: { value: "api" as CapabilitySource, label: "接口" },
  Heuristic: { value: "heuristic" as CapabilitySource, label: "启发式" },
  Manual: { value: "manual" as CapabilitySource, label: "手动" },
});

export interface PetState {
  id: string;
  name: string;
  enabled: boolean;
  size: number;
  spriteDataUrl: string | null;
  sourceDataUrl: string | null;
  spriteLayout: "zen-4x4" | "dimagent-v2";
}

export interface PetCollectionState {
  pets: PetState[];
}

export interface PetGenerateInput {
  providerId: string;
  modelId: string;
  sourceDataUrl: string;
  style: string;
}

export type PetStatus = "idle" | "working" | "waiting" | "done" | "error";

export interface PetActivity {
  status: PetStatus;
  sessions: Array<{ id: string; name: string; status: "running" | "needs_action" | "done" | "error" }>;
}

export interface ModelCapabilities {
  reasoning?: boolean;
  vision?: boolean;
  toolCall?: boolean;
  media?: boolean;
  /** 图片编辑/生成能力，与 vision（读图）及 media（媒体输入）独立。 */
  imageEdit?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** 模型支持的推理强度档位；为空表示不限制 */
  reasoningEfforts?: ReasoningEffort[];
  /** 对话端点覆盖；空/未设为 auto */
  chatEndpoint?: ModelChatEndpoint;
  source?: CapabilitySource;
}

export interface ProviderModel {
  id: string;
  name: string;
  enabled: boolean;
  /** 是否用户手动/自定义添加（相对拉取或目录匹配） */
  custom?: boolean;
  capabilities?: ModelCapabilities;
}

/** 预览拉取模型列表的连接信息（不落库）；providerId 存在时 apiKey 可留空沿用已存 Key */
export interface PreviewModelsInput {
  providerId?: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  userAgent?: string;
}

/** ChatGPT OAuth 登录状态（UI 展示；不含任何令牌明文） */
/**
 * Codex CLI 授权第一步的结果：authorizeUrl 供手动复制，
 * redirectUri 是授权完成后浏览器地址栏应出现的前缀。
 */
export interface CodexLoginStart {
  authorizeUrl: string;
  redirectUri: string;
}

export interface ChatGptAuthStatus {
  /** 已登录（存在刷新令牌） */
  loggedIn: boolean;
  /** 当前登录使用的授权客户端；未登录时省略。 */
  profile?: "zen" | "codex";
  /** 账号邮箱（id_token claims；未解析到为空） */
  email?: string;
  /** ChatGPT 账号/组织 id（chatgpt-account-id 请求头来源） */
  accountId?: string;
  /** 订阅类型（plus / team / business / enterprise…） */
  planType?: string;
  /** access_token 过期时间戳（ms；0 表示未知） */
  expiresAt: number;
}

/** Zen 本机从已完成的模型步骤统计的 token 用量，不代表账号订阅额度。 */
export interface ModelTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  /** 收到用量的模型步骤数，不等同于对话数。 */
  usageEvents: number;
}

export interface ProviderUsageSnapshot {
  providerId: string;
  source: "local";
  total: ModelTokenUsage;
  /** 按设备当前时区的自然日统计。 */
  today: ModelTokenUsage;
  byModel: Array<{ modelId: string; usage: ModelTokenUsage }>;
  updatedAt: number | null;
}

/** UI-facing provider：apiKey 不回传明文，仅 hasApiKey / apiKeyMask */
export interface ProviderSummary {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  userAgent?: string;
  enabled: boolean;
  /** 认证模式：api-key（默认）或 chatgpt-oauth */
  authMode?: ProviderAuthMode;
  hasApiKey: boolean;
  apiKeyMask: string;
  models: ProviderModel[];
  createdAt: number;
  updatedAt: number;
}

export interface ProviderInput {
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  userAgent?: string;
  enabled?: boolean;
  /** 认证模式；缺省 api-key。chatgpt-oauth 时 apiKey 可为空（令牌由登录流程写入） */
  authMode?: ProviderAuthMode;
  /** 新增时随供应商一并写入的模型 */
  models?: Array<{
    id: string;
    name?: string;
    enabled?: boolean;
    custom?: boolean;
    capabilities?: ModelCapabilities;
  }>;
}

export interface ModelSelection {
  providerId: string | null;
  modelId: string | null;
}

export interface AddModelInput {
  providerId: string;
  id: string;
  name?: string;
  enabled?: boolean;
  custom?: boolean;
  /** 可选：手动覆盖能力 */
  capabilities?: ModelCapabilities;
}

/** 批量新增模型（中转网关拉取后一键导入）：单事务写入，避免逐条 IPC 往返 */
export interface AddModelsInput {
  providerId: string;
  models: Array<Omit<AddModelInput, "providerId">>;
}

export interface UpdateModelInput {
  providerId: string;
  id: string;
  name?: string;
  enabled?: boolean;
  capabilities?: ModelCapabilities;
}

export interface SetModelsEnabledInput {
  providerId: string;
  modelIds: string[];
  enabled: boolean;
}

export interface CatalogVendor {
  id: string;
  label: string;
  logo?: string;
}

export interface CatalogModel {
  vendor: string;
  vendorLabel: string;
  /** 目录内唯一键，用于匹配（通常为规范 model id） */
  modelKey: string;
  id: string;
  name: string;
  capabilities: ModelCapabilities;
  /** 发布日期（models.dev release_date，ISO YYYY-MM-DD）；种子数据无此字段 */
  releaseDate?: string;
}

export interface CatalogMatch {
  /** 命中的目录模型；未命中为空 */
  model: CatalogModel | null;
  /** 输入 ID 拆分后的候选 key */
  candidates: string[];
}

/** 一键实时更新目录的结果 */
export interface CatalogRefreshResult {
  /** 更新后目录内模型数量 */
  count: number;
  /** 本次更新时间戳（ms） */
  updatedAt: number;
}

export interface FetchModelsResult {
  models: Array<{
    id: string;
    name: string;
    enabled?: boolean;
    capabilities?: ModelCapabilities;
  }>;
  fetchedAt: number;
}
