import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { RawMessage, RawMinutes } from "../work-integration/extract";
import { resolveLarkCliPath } from "./cli";

const execFileAsync = promisify(execFile);

/** 单条只读命令的超时；收集整批另有预算，见 collector.ts */
const READ_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 16 * 1024 * 1024;
/** 同时跑几条 lark-cli，避免把 CLI 和网络打满 */
const MAX_CONCURRENT = 2;

let running = 0;
const waiting: Array<() => void> = [];

async function withSlot<T>(task: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running += 1;
  try {
    return await task();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

/** 权限类报错（缺 scope / 资源不可见）：上层必须明确提示，绝不降级成读整群消息 */
const PERMISSION_HINTS = /missing scope|permission denied|无权限|access denied|9999167[0-9]|99991663/i;
/** 登录态失效 */
const AUTH_HINTS = /not logged in|未登录|session expired|登录已过期|unauthori[sz]ed/i;

/** CLI 失败归一化成稳定错误码，避免把 stderr 原文（可能含内部细节）抛给上层 */
function cliErrorCode(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const detail = [
    typeof stderr === "string" ? stderr : "",
    error instanceof Error ? error.message : String(error),
  ].join(" ");
  if (PERMISSION_HINTS.test(detail)) {
    return "lark_permission_denied";
  }
  if (AUTH_HINTS.test(detail)) {
    return "lark_not_logged_in";
  }
  if ((error as { killed?: boolean }).killed) {
    return "lark_timeout";
  }
  return "lark_cli_failed";
}

/** 读类命令一律 --as user：读取失败不得静默回退 bot 身份 */
async function cliJson(args: string[]): Promise<unknown> {
  const cliPath = resolveLarkCliPath();
  if (!cliPath) {
    throw new Error("lark_cli_missing");
  }
  return withSlot(async () => {
    try {
      const { stdout } = await execFileAsync(cliPath, [...args, "--as", "user", "--format", "json"], {
        timeout: READ_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
      });
      return JSON.parse(String(stdout)) as unknown;
    } catch (error) {
      throw new Error(cliErrorCode(error));
    }
  });
}

/** 兼容 {items:[...]} / {data:{items:[...]}} / 直接数组 三种返回形状 */
function pickArray(payload: unknown, keys: string[]): Array<Record<string, unknown>> {
  const queue: unknown[] = [payload];
  let guard = 0;
  while (queue.length && guard < 50) {
    guard += 1;
    const node = queue.shift();
    if (Array.isArray(node)) {
      if (node.length && typeof node[0] === "object") {
        return node as Array<Record<string, unknown>>;
      }
      continue;
    }
    if (node && typeof node === "object") {
      const record = node as Record<string, unknown>;
      for (const key of keys) {
        if (Array.isArray(record[key])) {
          return record[key] as Array<Record<string, unknown>>;
        }
      }
      for (const value of Object.values(record)) {
        if (value && typeof value === "object") {
          queue.push(value);
        }
      }
    }
  }
  return [];
}

function str(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

/** 秒/毫秒都兼容；返回毫秒 */
function timeOf(record: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const raw = record[key];
    const value = typeof raw === "string" ? Number(raw) : raw;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
    }
  }
  return null;
}

/** 本地时区 ISO8601（`+messages-search` 只收带偏移的时间，不收 epoch 秒） */
function isoLocal(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(Math.floor(Math.abs(value))).padStart(2, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const offset = `${sign}${pad(offsetMinutes / 60)}:${pad(offsetMinutes % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offset}`;
}

/** 发送者名：`+messages-search` 把发送者放在 sender 对象里，其它命令用扁平字段 */
function senderNameOf(record: Record<string, unknown>): string | null {
  const sender = record["sender"];
  if (sender && typeof sender === "object") {
    const name = str(sender as Record<string, unknown>, "name", "sender_name", "user_name");
    if (name) {
      return name;
    }
  }
  return str(record, "sender_name", "senderName", "name");
}

/** 正文：CLI 已把消息体渲染成文本；对象形态兜底取 text */
function contentOf(record: Record<string, unknown>): string | null {
  const raw = record["content"] ?? record["text"];
  if (typeof raw === "string") {
    return raw.trim() || null;
  }
  if (raw && typeof raw === "object") {
    return str(raw as Record<string, unknown>, "text", "content");
  }
  return null;
}

/** 群消息检索（不含私聊）；filter 只允许作用在「谁相关」的维度上 */
async function searchGroupMessages(
  from: number,
  to: number,
  filter: string[],
): Promise<RawMessage[]> {
  const payload = await cliJson([
    "im",
    "+messages-search",
    "--chat-type",
    "group",
    "--start",
    isoLocal(from),
    "--end",
    isoLocal(to),
    "--page-all",
    "--no-reactions",
    ...filter,
  ]);
  return pickArray(payload, ["items", "messages", "data"])
    .map((record) => {
      const messageId = str(record, "message_id", "messageId");
      const chatId = str(record, "chat_id", "chatId");
      const text = contentOf(record);
      const sentAt = timeOf(record, "create_time", "sentAt", "createTime");
      if (!messageId || !chatId || !text || !sentAt) {
        return null;
      }
      return {
        messageId,
        chatId,
        chatName: str(record, "chat_name", "chatName") ?? chatId,
        senderName: senderNameOf(record),
        sentAt,
        text,
      } satisfies RawMessage;
    })
    .filter((item): item is RawMessage => item !== null);
}

/**
 * 与本账号相关的群消息：本人发送 + 明确 @我。
 * 两条查询并发（共享 withSlot 节流），按 messageId 去重；
 * 不用 --at-chatter-ids（它会把 @所有人 也算进来）。
 */
export async function searchMyMessages(
  openId: string,
  from: number,
  to: number,
): Promise<RawMessage[]> {
  const [sent, mentioned] = await Promise.all([
    searchGroupMessages(from, to, ["--sender", openId]),
    searchGroupMessages(from, to, ["--is-at-me"]),
  ]);
  const seen = new Set<string>();
  const merged: RawMessage[] = [];
  for (const message of [...sent, ...mentioned]) {
    if (seen.has(message.messageId)) {
      continue;
    }
    seen.add(message.messageId);
    merged.push(message);
  }
  return merged;
}

interface FoundMinute {
  minuteToken: string;
  title: string;
  startedAt: number;
}

/** 妙记查询必须带本人条件（owner / participant），不做全量拉取 */
async function queryMinutes(
  from: number,
  to: number,
  identity: "--owner-ids" | "--participant-ids",
): Promise<FoundMinute[]> {
  const payload = await cliJson([
    "minutes",
    "+search",
    // `minutes +search` 只接受 ISO8601（或 YYYY-MM-DD），不收 epoch 秒
    "--start",
    isoLocal(from),
    "--end",
    isoLocal(to),
    identity,
    "me",
  ]);
  return pickArray(payload, ["items", "minutes", "data"])
    .map((record) => {
      const minuteToken = str(record, "minute_token", "minuteToken", "token");
      if (!minuteToken) {
        return null;
      }
      return {
        minuteToken,
        title: str(record, "title", "topic") ?? minuteToken,
        startedAt: timeOf(record, "start_time", "startTime", "create_time") ?? from,
      };
    })
    .filter((item): item is FoundMinute => item !== null);
}

/** 我拥有或参与的妙记；both 时分别查询再按 minuteToken 去重 */
export async function searchMinutes(
  from: number,
  to: number,
  scope: "owned" | "participated" | "both",
): Promise<FoundMinute[]> {
  const queries =
    scope === "both"
      ? [queryMinutes(from, to, "--owner-ids"), queryMinutes(from, to, "--participant-ids")]
      : [queryMinutes(from, to, scope === "owned" ? "--owner-ids" : "--participant-ids")];
  const seen = new Set<string>();
  const found: FoundMinute[] = [];
  for (const minute of (await Promise.all(queries)).flat()) {
    if (seen.has(minute.minuteToken)) {
      continue;
    }
    seen.add(minute.minuteToken);
    found.push(minute);
  }
  return found;
}

/** 只取总结与待办产物，不取逐字稿（体积大，且可能落盘） */
export async function fetchMinuteArtifacts(
  minutes: Array<{ minuteToken: string; title: string; startedAt: number }>,
): Promise<RawMinutes[]> {
  const result: RawMinutes[] = [];
  for (const minute of minutes) {
    try {
      const payload = await cliJson([
        "minutes",
        "+detail",
        "--minute-tokens",
        minute.minuteToken,
        "--summary",
        "--todo",
      ]);
      const record = (Array.isArray(payload) ? payload[0] : payload) as Record<string, unknown> | undefined;
      const summary = str(record ?? {}, "summary", "ai_summary", "text") ?? "";
      const todoRaw = (record ?? {})["todo"] ?? (record ?? {})["todos"];
      const todos = Array.isArray(todoRaw)
        ? todoRaw
            .map((entry) =>
              typeof entry === "string"
                ? entry
                : str((entry ?? {}) as Record<string, unknown>, "content", "text", "title"),
            )
            .filter((entry): entry is string => !!entry)
        : [];
      if (!summary && !todos.length) {
        continue;
      }
      result.push({
        minuteToken: minute.minuteToken,
        title: minute.title,
        ownerName: null,
        startedAt: minute.startedAt,
        summary,
        todos,
      });
    } catch {
      // 单条纪要失败按跳过处理，不影响整批
      continue;
    }
  }
  return result;
}
