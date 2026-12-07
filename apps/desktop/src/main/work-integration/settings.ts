import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { WorkIntegrationSettings } from "@zen/shared";
import { DEFAULT_WORK_INTEGRATION_SETTINGS, isWorkAccessDayPolicy } from "@zen/shared";

import { zenRoot } from "../zen-dir";

/**
 * 设置单独落 ~/.zen/work-integration.json，不进 AgentSettings：
 * 里面有工作目录授权，绝不能被配置云同步推到远端（安全评审 S3）。
 */
function settingsFile(): string {
  return join(zenRoot(), "work-integration.json");
}

/**
 * 只认当前字段白名单：旧版本写过 chatScopes / chatNames / minutesEnabled /
 * minutesScope，读取时忽略，保存时也不会原样带回。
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
  return picked;
}

export function readWorkIntegrationSettings(): WorkIntegrationSettings {
  try {
    const raw = JSON.parse(readFileSync(settingsFile(), "utf8")) as unknown;
    return { ...DEFAULT_WORK_INTEGRATION_SETTINGS, ...pickKnownFields(raw) };
  } catch {
    return { ...DEFAULT_WORK_INTEGRATION_SETTINGS };
  }
}

export function writeWorkIntegrationSettings(
  patch: Partial<WorkIntegrationSettings>,
): WorkIntegrationSettings {
  // patch 也可能来自旧渲染层，落盘前同样只留白名单字段
  const next: WorkIntegrationSettings = {
    ...readWorkIntegrationSettings(),
    ...pickKnownFields(patch),
  };
  // 间隔下限 15 分钟，避免把 lark-cli 打满
  next.intervalMinutes = Math.max(15, Math.round(next.intervalMinutes || 60));
  next.maxItemsPerRun = Math.min(60, Math.max(1, Math.round(next.maxItemsPerRun || 30)));
  const file = settingsFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2), "utf8");
  return next;
}
