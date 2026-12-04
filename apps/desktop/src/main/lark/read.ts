import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { RawMessage, RawMinutes } from "../work-integration/extract";
import { resolveLarkCliPath } from "./cli";

const execFileAsync = promisify(execFile);

/** 单条只读命令的超时；错误码统一归一化成 lark_timeout */
const READ_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 16 * 1024 * 1024;
/** 同时跑几条 lark-cli，避免把 CLI 和网络打满 */
const MAX_CONCURRENT = 2;
/**
 * `minutes +search` 没有 `--page-all`（默认 page_size=15），窗口内条数超过一页会被静默截断，
 * 所以自己用 `--page-token` 翻页；页大小与页数都设上限，绝不无限循环。
 */
const MINUTES_PAGE_SIZE = 30;
const MINUTES_MAX_PAGES = 5;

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

/**
 * 不能按「本条跳过」处理的错误：缺 scope / 未登录 / CLI 缺失都是整条链路口径问题，
 * 继续处理剩余条目只会把「无权读取」伪装成「成功 0 条」。
 * 响应形状不认识同样上抛：解析不出来时「成功 0 条」是谎报。
 */
const FATAL_READ_ERRORS = new Set([
  "lark_permission_denied",
  "lark_not_logged_in",
  "lark_cli_missing",
  "lark_unexpected_response",
]);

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

/** 发送者 open_id：判断「这条是不是我自己发的」必须靠 id，不能靠名字 */
function senderIdOf(record: Record<string, unknown>): string | null {
  const sender = record["sender"];
  if (sender && typeof sender === "object") {
    const id = str(sender as Record<string, unknown>, "id", "open_id", "sender_id");
    if (id) {
      return id;
    }
  }
  return str(record, "sender_id", "senderId", "sender_open_id");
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

/** 消息检索；chatType 与 filter 决定「哪一类」消息，不在这里做范围兜底 */
async function searchMessages(input: {
  from: number;
  to: number;
  chatType: "group" | "p2p";
  filter: string[];
  sourceKind: RawMessage["sourceKind"];
}): Promise<RawMessage[]> {
  const payload = await cliJson([
    "im",
    "+messages-search",
    "--chat-type",
    input.chatType,
    "--start",
    isoLocal(input.from),
    "--end",
    isoLocal(input.to),
    "--page-all",
    "--no-reactions",
    ...input.filter,
  ]);
  const labelKey = input.chatType === "p2p" ? "chat_partner" : "chat_name";
  return pickArray(payload, ["items", "messages", "data"])
    .map((record) => {
      const messageId = str(record, "message_id", "messageId");
      const chatId = str(record, "chat_id", "chatId");
      const text = contentOf(record);
      const sentAt = timeOf(record, "create_time", "sentAt", "createTime");
      if (!messageId || !chatId || !text || !sentAt) {
        return null;
      }
      const partner = record["chat_partner"];
      const partnerName =
        partner && typeof partner === "object"
          ? str(partner as Record<string, unknown>, "name")
          : null;
      return {
        messageId,
        chatId,
        // 私聊没有群名：用对方名字作为来源名
        chatName: str(record, labelKey, "chat_name", "chatName") ?? partnerName ?? chatId,
        senderName: senderNameOf(record),
        senderId: senderIdOf(record),
        sentAt,
        text,
        sourceKind: input.sourceKind,
      } satisfies RawMessage;
    })
    .filter((item): item is RawMessage => item !== null);
}

/**
 * 群里明确 @ 我的消息。
 * 只用 `--is-at-me`：`--at-chatter-ids` 会把 `@所有人` 也算进来，
 * 正文里写了名字、普通群回复都不算「@我」。
 */
export async function searchGroupMentions(from: number, to: number): Promise<RawMessage[]> {
  return searchMessages({ from, to, chatType: "group", filter: ["--is-at-me"], sourceKind: "group_mention" });
}

/**
 * 别人发给我的私聊。
 * 检索接口没有「排除发送者」的过滤条件，所以查询限定为 p2p + 时间窗，
 * 再按发送者 open_id 剔除本人发出的回复（按 id 判定，不按名字）。
 * 发送者 id 缺失时判不出方向，按 fail-closed 丢弃：宁可漏收，
 * 也不能把自己发出的消息当成「别人指派给我」。
 */
export async function searchDms(
  selfOpenId: string,
  from: number,
  to: number,
): Promise<RawMessage[]> {
  const all = await searchMessages({ from, to, chatType: "p2p", filter: [], sourceKind: "dm" });
  return all.filter(
    (message) =>
      typeof message.senderId === "string" &&
      message.senderId.trim() !== "" &&
      message.senderId !== selfOpenId,
  );
}

interface FoundMinute {
  minuteToken: string;
  title: string;
  startedAt: number;
}

/**
 * 下一页游标：只有 `has_more` 不是 false 且 token 非空才继续，
 * 避免服务端返回空/重复 token 时反复请求同一页。
 */
function nextPageTokenOf(payload: unknown): string | null {
  const nodes: Array<Record<string, unknown>> = [];
  const push = (value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      nodes.push(value as Record<string, unknown>);
    }
  };
  push(payload);
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    push(record["data"]);
    push(record["result"]);
  }
  for (const node of nodes) {
    if (node["has_more"] === false || node["hasMore"] === false) {
      continue;
    }
    const token = str(node, "page_token", "pageToken", "next_page_token", "nextPageToken");
    if (token) {
      return token;
    }
  }
  return null;
}

/** 收集一页纪要，按 token 去重后追加 */
function collectMinutes(
  records: Array<Record<string, unknown>>,
  seen: Set<string>,
  found: FoundMinute[],
  from: number,
): void {
  for (const record of records) {
    const minuteToken = str(record, "minute_token", "minuteToken", "token");
    if (!minuteToken || seen.has(minuteToken)) {
      continue;
    }
    seen.add(minuteToken);
    found.push({
      minuteToken,
      title: str(record, "title", "topic") ?? minuteToken,
      startedAt: timeOf(record, "start_time", "startTime", "create_time") ?? from,
    });
  }
}

/**
 * 我参加的会议纪要。
 * 只按参与者查：拥有妙记不等于参加了会议，受邀或能打开纪要也不算参会证据，
 * 所以不再用 `--owner-ids me`。
 * 该命令没有 `--page-all`，必须自己翻页，否则超过一页的纪要会被静默丢掉。
 */
export async function searchMinutes(from: number, to: number): Promise<FoundMinute[]> {
  const seen = new Set<string>();
  const found: FoundMinute[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < MINUTES_MAX_PAGES; page += 1) {
    const payload = await cliJson([
      "minutes",
      "+search",
      // `minutes +search` 只接受 ISO8601（或 YYYY-MM-DD），不收 epoch 秒
      "--start",
      isoLocal(from),
      "--end",
      isoLocal(to),
      "--participant-ids",
      "me",
      "--page-size",
      String(MINUTES_PAGE_SIZE),
      ...(pageToken ? ["--page-token", pageToken] : []),
    ]);
    collectMinutes(pickArray(payload, ["items", "minutes", "data"]), seen, found, from);
    const next = nextPageTokenOf(payload);
    if (!next || next === pageToken) {
      break;
    }
    pageToken = next;
  }
  return found;
}

/**
 * `minutes +detail` 的既定输出形状（lark-meeting/references/lark-minutes-detail.md）：
 * `{ minutes: [{ minute_token, title, note_id, artifacts: { summary, todos } }] }`。
 * 顶层直接是数组的形态也接受（历史兼容）。除此之外不认识的包装层一律不做递归解包：
 * 猜出来的「正文」比明确失败更危险。
 */
const MINUTE_DETAIL_KEYS = [
  "minutes",
  "minute_token",
  "minuteToken",
  "title",
  "note_id",
  "noteId",
  "artifacts",
];

/**
 * 单条纪要对象的形状校验，顶层对象与 `minutes` 数组首元素共用同一套规则。
 * - 空对象：确实没内容，返回 null；
 * - 含任一已知字段：认这条记录；
 * - 非空但一个已知字段都没有：形状不认识，抛 lark_unexpected_response。
 * 只看键名不看类型会把 `{foo: 1}` 当成合法纪要，所以必须先过这一关。
 */
function assertMinuteShape(record: Record<string, unknown>): Record<string, unknown> | null {
  const keys = Object.keys(record);
  if (keys.length === 0) {
    return null;
  }
  if (keys.some((key) => MINUTE_DETAIL_KEYS.includes(key))) {
    return record;
  }
  throw new Error("lark_unexpected_response");
}

/**
 * 取第一条纪要对象。
 * - 空数组 / 空对象 / 只有 title 没有产物：返回 null，由调用方当作「确实没内容」跳过；
 * - `minutes` 存在但不是数组，或首元素非空却无已知字段：形状不认识，抛 lark_unexpected_response。
 */
function minuteRecordOf(payload: unknown): Record<string, unknown> | null {
  if (Array.isArray(payload)) {
    const first: unknown = payload[0];
    return first && typeof first === "object" && !Array.isArray(first)
      ? assertMinuteShape(first as Record<string, unknown>)
      : null;
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("lark_unexpected_response");
  }
  const record = payload as Record<string, unknown>;
  // 键名在已知字段里不代表值可用：`minutes: "oops"` 只会静默产出空结果
  if ("minutes" in record) {
    if (!Array.isArray(record["minutes"])) {
      throw new Error("lark_unexpected_response");
    }
    return minuteRecordOf(record["minutes"]);
  }
  return assertMinuteShape(record);
}

/** 产物对象：只认文档里的 `artifacts`，缺省就是没产物 */
function minuteArtifactsOf(record: Record<string, unknown>): Record<string, unknown> {
  const raw = record["artifacts"];
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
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
      const record = minuteRecordOf(payload);
      if (!record) {
        continue;
      }
      const artifacts = minuteArtifactsOf(record);
      const summary = str(artifacts, "summary") ?? "";
      const todoRaw = artifacts["todos"] ?? artifacts["todo"];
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
    } catch (error) {
      // 权限类/登录态/CLI 缺失必须上抛：吞掉会让「读正文」被误记成「成功 0 条」，
      // 检索通过、正文读不到时用户看不到「无权读取」。
      const code = error instanceof Error ? error.message.trim() : "";
      if (FATAL_READ_ERRORS.has(code)) {
        throw error;
      }
      // 单条超时、单条 5xx 等按跳过处理，不影响整批
      continue;
    }
  }
  return result;
}
