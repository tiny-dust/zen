import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { WorkDocSource, WorkIntegrationSettings } from "@vela/shared";
import {
  DEFAULT_WORK_INTEGRATION_SETTINGS,
  DEFAULT_WORK_SCHEDULE,
  dayPolicyFromFrequency,
  frequencyFromDayPolicy,
  isWorkAccessDayPolicy,
  MAX_WORK_DOC_SOURCES,
  normalizeWorkExtractModel,
  normalizeWorkIgnoreSources,
  normalizeWorkLinkUrl,
  normalizeWorkProjectKey,
  normalizeWorkProjectUrl,
  normalizeWorkSchedule,
  parseWorkSchedule,
  WORK_DOC_SOURCE_MIN_INTERVAL_MINUTES,
  WORK_MIN_INTERVAL_MINUTES,
} from "@vela/shared";

import { zenRoot } from "../zen-dir";
import { decodeProjectKeyFromUrl } from "./meegle";

/**
 * 设置单独落 ~/.zen/work-integration.json，不进 AgentSettings：
 * 里面有工作目录授权，绝不能被配置云同步推到远端（安全评审 S3）。
 */
function settingsFile(): string {
  return join(zenRoot(), "work-integration.json");
}

const DEFAULT_DOC_INTERVAL_MINUTES = 60;
const MAX_LABEL = 80;

/** 旧名兼容：字段从 sources 改名 docSources，函数名沿用一份别名减少外部改动 */
export const sanitizeLinkSources = sanitizeDocSources;

/**
 * 文档来源的严格归一化：非法条目直接丢弃（fail-closed），
 * 不把 http / 超长 / 空主机名的 URL 落盘，也不接受重复 id。
 */
export function sanitizeDocSources(raw: unknown): WorkDocSource[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkDocSource[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const id = typeof record["id"] === "string" ? record["id"].trim() : "";
    const url = normalizeWorkLinkUrl(record["url"]);
    if (!id || id.length > 64 || !url || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const labelRaw = typeof record["label"] === "string" ? record["label"].trim() : "";
    const intervalRaw = record["intervalMinutes"];
    const interval =
      typeof intervalRaw === "number" && Number.isFinite(intervalRaw)
        ? Math.max(WORK_DOC_SOURCE_MIN_INTERVAL_MINUTES, Math.round(intervalRaw))
        : DEFAULT_DOC_INTERVAL_MINUTES;
    const lastRaw = record["lastScannedAt"];
    const lastScannedAt =
      typeof lastRaw === "number" && Number.isFinite(lastRaw) && lastRaw > 0
        ? Math.round(lastRaw)
        : null;
    out.push({
      id,
      url,
      label: labelRaw ? labelRaw.slice(0, MAX_LABEL) : url,
      intervalMinutes: interval,
      enabled: record["enabled"] !== false,
      lastScannedAt,
    });
    if (out.length >= MAX_WORK_DOC_SOURCES) {
      break;
    }
  }
  return out;
}

/**
 * 只认当前字段白名单：旧版本写过 chatScopes / chatNames / minutesEnabled /
 * minutesScope，读取时忽略，保存时也不会原样带回。
 *
 * 迁移规则（只读一次，不写回旧字段）：
 * - 新配置有 `docSources` → 用它；
 * - 否则旧配置的 `sources` 当作 `docSources`；
 * - `projectUrl` 单独一条，旧配置没有该字段时为 null。
 */
function pickKnownFields(raw: unknown): Partial<WorkIntegrationSettings> {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const record = raw as Record<string, unknown>;
  const picked: Partial<WorkIntegrationSettings> = {};
  if (typeof record["enabled"] === "boolean") {
    picked.enabled = record["enabled"];
  }
  if (typeof record["intervalMinutes"] === "number") {
    picked.intervalMinutes = record["intervalMinutes"];
  }
  if (typeof record["autoAdvance"] === "boolean") {
    picked.autoAdvance = record["autoAdvance"];
  }
  if (typeof record["workspacePath"] === "string" || record["workspacePath"] === null) {
    picked.workspacePath = record["workspacePath"] as string | null;
  }
  if (typeof record["maxItemsPerRun"] === "number") {
    picked.maxItemsPerRun = record["maxItemsPerRun"];
  }
  if (typeof record["lookbackMinutes"] === "number") {
    picked.lookbackMinutes = record["lookbackMinutes"];
  }
  // 枚举校验：不认识的值直接丢掉（沿用默认 all），不让脏配置改变收集节奏
  if (isWorkAccessDayPolicy(record["accessDayPolicy"])) {
    picked.accessDayPolicy = record["accessDayPolicy"];
  }
  // 项目地址：非法值落回 null（不在读取路径里拒绝整份设置）
  const projectUrl = normalizeWorkProjectUrl(record["projectUrl"]);
  if (projectUrl) {
    picked.projectUrl = projectUrl;
  } else if (record["projectUrl"] === null) {
    picked.projectUrl = null;
  }
  // 项目空间：新字段（simple_name / project_key），非法值一律当「没配」
  const projectKey = normalizeWorkProjectKey(record["projectKey"]);
  if (projectKey) {
    picked.projectKey = projectKey;
  } else if (record["projectKey"] === null) {
    picked.projectKey = null;
  }
  if (typeof record["projectName"] === "string") {
    const name = record["projectName"].trim();
    picked.projectName = name ? name.slice(0, MAX_LABEL) : null;
  } else if (record["projectName"] === null) {
    picked.projectName = null;
  }
  // 忽略项：存在就按白名单归一化（非数组视为脏配置，落回默认三项；空数组是合法值）
  if (record["ignoreSources"] !== undefined) {
    picked.ignoreSources = normalizeWorkIgnoreSources(record["ignoreSources"]);
  }
  // 文档来源：新字段优先，旧字段 `sources` 只作为迁移来源读取一次
  if (Array.isArray(record["docSources"])) {
    picked.docSources = sanitizeDocSources(record["docSources"]);
  } else if (Array.isArray(record["sources"])) {
    picked.docSources = sanitizeDocSources(record["sources"]);
  }
  // 整理用模型：null 表示跟随全局默认；缺字段/缺项/超长/非字符串一律落 null，不留半截脏配置
  if (record["extractModel"] !== undefined) {
    picked.extractModel = normalizeWorkExtractModel(record["extractModel"]);
  }
  // 自动查询时段：合法才收（非法值不落盘，写入入口会明确回原因）
  if (record["schedule"] !== undefined) {
    const parsed = parseWorkSchedule(record["schedule"]);
    if (parsed.ok) {
      picked.schedule = parsed.value;
    }
  }
  return picked;
}

/**
 * 旧链接 → 空间标识的解析器（`meegle url decode`，离线）。
 * 只读路径是同步的，所以这里同步调用；解析结果按 URL 记忆，避免每次读设置都起子进程。
 */
let projectKeyResolver: (url: string) => string | null = decodeProjectKeyFromUrl;
const migratedKeys = new Map<string, string | null>();

/**
 * 注入点（测试用）：传 null 恢复默认真实实现。
 * 同时清空迁移缓存，避免上一组用例的结果污染下一组。
 */
export function setProjectKeyResolver(resolver: ((url: string) => string | null) | null): void {
  projectKeyResolver = resolver ?? decodeProjectKeyFromUrl;
  migratedKeys.clear();
}

function resolveProjectKeyFromUrl(url: string): string | null {
  if (migratedKeys.has(url)) {
    return migratedKeys.get(url) ?? null;
  }
  let key: string | null = null;
  try {
    key = normalizeWorkProjectKey(projectKeyResolver(url));
  } catch {
    // 解析失败（没装 CLI、输出格式变了）→ 落 null，保留旧链接继续显示「未接通」
    key = null;
  }
  migratedKeys.set(url, key);
  return key;
}

export function readWorkIntegrationSettings(): WorkIntegrationSettings {
  try {
    const raw = JSON.parse(readFileSync(settingsFile(), "utf8")) as unknown;
    const known = pickKnownFields(raw);
    // 旧配置有 sources 但一条都没解析出来时也要落成空数组，而不是回落到默认以外的东西
    if (known.docSources === undefined && raw && typeof raw === "object") {
      const record = raw as Record<string, unknown>;
      if (Array.isArray(record["sources"]) || Array.isArray(record["docSources"])) {
        known.docSources = [];
      }
    }
    const settings: WorkIntegrationSettings = {
      ...DEFAULT_WORK_INTEGRATION_SETTINGS,
      ...known,
    };
    // 查询时段：新字段优先；旧配置没有 schedule 时按 accessDayPolicy 迁移
    // （all → 每天 00:00–23:59，即行为不变；workday/restday → 法定工作日/休息日全天）。
    settings.schedule =
      known.schedule ?? {
        ...DEFAULT_WORK_SCHEDULE,
        frequency: frequencyFromDayPolicy(settings.accessDayPolicy),
      };
    // accessDayPolicy 从此是 schedule.frequency 的派生显示值（旧界面与手机端仍读它）
    settings.accessDayPolicy = dayPolicyFromFrequency(settings.schedule.frequency);
    // 旧配置只有链接：读时尝试迁移成 projectKey（不写盘，等下次保存；
    // 迁移失败保持 null，界面继续按「未接通」提示，不猜空间）
    if (!settings.projectKey && settings.projectUrl) {
      const migrated = resolveProjectKeyFromUrl(settings.projectUrl);
      if (migrated) {
        settings.projectKey = migrated;
      }
    }
    return settings;
  } catch {
    return { ...DEFAULT_WORK_INTEGRATION_SETTINGS };
  }
}

export function writeWorkIntegrationSettings(
  patch: Partial<WorkIntegrationSettings>,
): WorkIntegrationSettings {
  // patch 也可能来自旧渲染层，落盘前同样只留白名单字段；
  // 旧字段 sources 若被旧界面传来，按文档来源接收，写回时只写 docSources。
  const known = pickKnownFields(patch);
  const current = readWorkIntegrationSettings();
  // 旧字段 accessDayPolicy 仍可写（旧界面还没改）：翻译成 schedule.frequency，时段沿用当前值。
  // 新字段 schedule 优先，不会被这次翻译覆盖。
  if (!known.schedule && known.accessDayPolicy) {
    known.schedule = {
      ...(normalizeWorkSchedule(current.schedule) ?? DEFAULT_WORK_SCHEDULE),
      frequency: frequencyFromDayPolicy(known.accessDayPolicy),
    };
  }
  const next: WorkIntegrationSettings = {
    ...current,
    ...known,
  };
  // schedule 是日期的唯一真相；脏值落回默认（全天每天），accessDayPolicy 由它派生
  next.schedule = normalizeWorkSchedule(next.schedule) ?? DEFAULT_WORK_SCHEDULE;
  next.accessDayPolicy = dayPolicyFromFrequency(next.schedule.frequency);
  // 间隔下限 15 分钟，避免把 lark-cli 打满
  next.intervalMinutes = Math.max(
    WORK_MIN_INTERVAL_MINUTES,
    Math.round(next.intervalMinutes || 60),
  );
  next.maxItemsPerRun = Math.min(60, Math.max(1, Math.round(next.maxItemsPerRun || 30)));
  // 新字段是唯一真相：一旦有了 projectKey（或本次显式清空），旧链接不再保留。
  // 否则先清空项目、之后又从旧链接自动迁回来，用户会看到「删了又回来了」。
  const patchTouchedProjectKey = "projectKey" in known;
  if (next.projectKey || patchTouchedProjectKey) {
    next.projectUrl = null;
  }
  // 显式清空空间时，展示名一起清掉（否则界面上会留着旧空间名）
  if (patchTouchedProjectKey && !next.projectKey) {
    next.projectName = null;
  }
  const file = settingsFile();
  mkdirSync(dirname(file), { recursive: true });
  // 只写当前结构：读过的旧 sources 会以 docSources 落盘，旧字段不再回写
  writeFileSync(file, JSON.stringify(next, null, 2), "utf8");
  return next;
}

/** 记录某条文档来源本次扫描时间；来源已被删除时静默忽略 */
export function markDocSourceScanned(sourceId: string, at = Date.now()): void {
  const settings = readWorkIntegrationSettings();
  const index = settings.docSources.findIndex((source) => source.id === sourceId);
  if (index < 0) {
    return;
  }
  const docSources = settings.docSources.map((source, i) =>
    i === index ? { ...source, lastScannedAt: at } : source,
  );
  writeWorkIntegrationSettings({ docSources });
}

/** 旧名兼容：collector 之外如果有旧调用仍用这个名字 */
export const markLinkSourceScanned = markDocSourceScanned;
