import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { RawMessage, RawMinutes } from "../work-integration/extract";
import { OUTBOUND_LINK_MAX_CHARS, sanitizeOutbound } from "../work-integration/extract";
import { resolveLarkCliPath } from "./cli";
import { displayNameOf, UNKNOWN_DM_NAME, UNKNOWN_GROUP_NAME } from "./source-name";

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

/**
 * 权限类报错（缺 scope / 资源不可见）：上层必须明确提示，绝不降级成读整群消息。
 * 131006 是 wiki 节点的「当前身份无权访问」，属于资源权限而不是读取故障。
 */
const PERMISSION_HINTS =
  /missing scope|permission denied|无权限|access denied|lacks access|131006|9999167[0-9]|99991663/i;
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

/**
 * 参数错误 / 无权限 / 登录失效时 lark-cli 仍以 exit code 0 返回
 * `{ok:false, error:{type, subtype, message, hint}}`，此时 execFile 不会报错。
 * 必须在解析层就转成失败，否则下游会把「命令失败」当成「查到了 0 条」。
 */
function cliFailureCodeOf(record: Record<string, unknown>): string {
  const detail: string[] = [];
  const error = record["error"];
  if (typeof error === "string") {
    detail.push(error);
  } else if (error && typeof error === "object" && !Array.isArray(error)) {
    const fields = error as Record<string, unknown>;
    // 错误码也参与判定：99991672 这类无权限码本身就能说明是缺 scope
    const code = fields["code"];
    if (typeof code === "number" || (typeof code === "string" && code.trim())) {
      detail.push(String(code));
    }
    for (const key of ["type", "subtype", "message", "hint"]) {
      const value = fields[key];
      if (typeof value === "string" && value.trim()) {
        detail.push(value.trim());
      }
    }
  }
  return cliErrorCode(new Error(detail.join(" ") || "lark cli reported ok:false"));
}

/** CLI 明确报错（`ok:false`）一律上抛；没有 ok 字段的响应保持原有形状解析 */
function assertCliOk(payload: unknown): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return;
  }
  const record = payload as Record<string, unknown>;
  if (record["ok"] === false) {
    throw new Error(cliFailureCodeOf(record));
  }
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
      const parsed = JSON.parse(String(stdout)) as unknown;
      assertCliOk(parsed);
      return parsed;
    } catch (error) {
      // 已经是归一化错误码时原样上抛，别二次包装成 lark_cli_failed
      const code = error instanceof Error ? error.message.trim() : "";
      if (/^lark_[a-z_]+$/.test(code)) {
        throw error;
      }
      throw new Error(cliErrorCode(error));
    }
  });
}

/**
 * 取数组结果。只认已确认的形状：直接数组、`{items:[...]}`、`{data:{items:[...]}}`
 * （`{ok, identity, data}` / `{result: ...}` 这类信封只沿 data / result 向下解一层层）。
 * - 合法空数组（`[]` / `{items:[]}`）→ 返回 []，表示「确实没有数据」；
 * - `{ok:false}` 或结构不认识 → 抛 lark_unexpected_response。
 * 猜不出结构时返回 []，会把「解析失败」谎报成「成功 0 条」，所以这里必须上抛。
 */
function pickArray(payload: unknown, keys: string[]): Array<Record<string, unknown>> {
  const found = findArray(payload, keys, 0);
  if (!found) {
    throw new Error("lark_unexpected_response");
  }
  return found;
}

/** 只在已知信封层（data / result）向下找，不遍历任意字段猜结构 */
function findArray(
  node: unknown,
  keys: string[],
  depth: number,
): Array<Record<string, unknown>> | null {
  if (depth > 3) {
    return null;
  }
  if (Array.isArray(node)) {
    if (!node.length) {
      return [];
    }
    const [first] = node;
    if (!first || typeof first !== "object" || Array.isArray(first)) {
      return null;
    }
    // 非对象元素当不了消息/纪要，直接丢掉
    return node.filter(
      (entry): entry is Record<string, unknown> =>
        !!entry && typeof entry === "object" && !Array.isArray(entry),
    );
  }
  if (!node || typeof node !== "object") {
    return null;
  }
  const record = node as Record<string, unknown>;
  // CLI 明确报错：不能当成「查到了 0 条」
  if (record["ok"] === false) {
    throw new Error("lark_unexpected_response");
  }
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      return findArray(value, keys, depth + 1);
    }
  }
  for (const key of ["data", "result"]) {
    if (key in record) {
      const nested = findArray(record[key], keys, depth + 1);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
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

/**
 * 时间字段归一化成毫秒：兼容 epoch 秒 / epoch 毫秒 / ISO8601 字符串。
 * 只认数字会把 ISO 时间的消息静默过滤掉（读到了却当成没读到）。
 */
function timeOf(record: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === "number") {
      const ms = epochMsOf(raw);
      if (ms !== null) {
        return ms;
      }
      continue;
    }
    if (typeof raw === "string") {
      const text = raw.trim();
      if (!text) {
        continue;
      }
      const ms = epochMsOf(Number(text)) ?? parseLarkLocalMs(text) ?? parseIsoMsOf(text);
      if (ms !== null) {
        return ms;
      }
    }
  }
  return null;
}

/** epoch 秒（< 1e12）与毫秒都认；非法值返回 null */
function epochMsOf(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}

/**
 * 飞书 CLI 输出的时间字段是 **+08:00 本地时间、且不带偏移**
 * （实测 `im +messages-search` 的 `create_time` 是 `2026-12-04 15:54`）。
 * 用 `Date.parse` 会按系统时区解释，同一字符串在 UTC / 东京 / 洛杉矶会落在不同时刻，
 * 所以这里按固定 +08:00 拼成 ISO 再解析。
 */
const LARK_LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const SHANGHAI_OFFSET_MINUTES = 8 * 60;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** `YYYY-MM-DD[ HH:mm[:ss]]` 按上海时区解析；字段越界返回 null，不交给 Date 自动进位 */
function parseLarkLocalMs(text: string): number | null {
  const match = LARK_LOCAL_TIME.exec(text);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? "0");
  const minute = Number(match[5] ?? "0");
  const second = Number(match[6] ?? "0");
  // 少这一关 `2026-02-31` 会被 Date 解释成 3 月 3 日，脏数据被当成合法时间
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const ms =
    Date.UTC(year, month - 1, day, hour, minute, second) - SHANGHAI_OFFSET_MINUTES * 60_000;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** 带显式时区偏移（Z / ±hh:mm）的 ISO8601：不带偏移的串不按系统时区猜 */
const ISO_WITH_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** ISO8601 字符串（带偏移或 Z）→ 毫秒；解析不出来返回 null */
function parseIsoMsOf(text: string): number | null {
  if (!ISO_WITH_ZONE.test(text)) {
    return null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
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
      const senderName = senderNameOf(record);
      return {
        messageId,
        chatId,
        // 来源名只放「谁私聊我 / 哪个群」：拿不到人可读的名字就显式未知，绝不回退成 chat_id
        chatName:
          input.chatType === "p2p"
            ? displayNameOf(partnerName) ?? displayNameOf(senderName) ?? UNKNOWN_DM_NAME
            : displayNameOf(str(record, "chat_name", "chatName")) ?? UNKNOWN_GROUP_NAME,
        senderName,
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
  /** 纪要所有者（`description` 里的「所有者:」）；检索接口没有独立字段 */
  ownerName: string | null;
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

/**
 * `minutes +search` 的条目只有 `token / display_info / meta_data`，没有 `title`、`start_time`
 * （2026-12-04 实测）。标题与开始时间只能从这两处文本兜底，提取不到才用 token + 窗口起点。
 */
const MINUTE_START_IN_DESCRIPTION = /开始时间[:：]\s*([\d.]{8,10}\s*[\d:]{5,8})/;
const MINUTE_OWNER_IN_DESCRIPTION =
  /所有者[:：]\s*([^\n]+?)(?=\s*(?:开始时间[:：]|时长[:：]|参与者[:：]|会议[:：]|$))/;

/** display_info 是自由文本，可能多行：取第一条非空行当标题 */
function firstLineOf(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return null;
}

function minuteDisplayTextOf(record: Record<string, unknown>): string | null {
  const display = record["display_info"] ?? record["displayInfo"];
  if (typeof display === "string") {
    return display;
  }
  if (display && typeof display === "object" && !Array.isArray(display)) {
    return str(display as Record<string, unknown>, "title", "name", "text");
  }
  return null;
}

/** 描述文本：优先 `meta_data.description`，扁平 `description` 也认 */
function minuteDescriptionOf(record: Record<string, unknown>): string | null {
  const meta = record["meta_data"] ?? record["metaData"];
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const text = str(meta as Record<string, unknown>, "description");
    if (text) {
      return text;
    }
  }
  return str(record, "description");
}

/** 标题：display_info 首行 → title/topic → token */
function minuteTitleOf(record: Record<string, unknown>, fallback: string): string {
  const displayText = minuteDisplayTextOf(record);
  const displayTitle = displayText ? firstLineOf(displayText) : null;
  return displayTitle ?? str(record, "title", "topic") ?? fallback;
}

/** `2026.12.02 19:31:03` → 固定 +08:00 的毫秒（补零后复用同一套本地时间解析） */
function parseMinuteDescriptionTime(text: string): number | null {
  const normalized = text
    .trim()
    .replace(/[.\-/]/g, "-")
    .replace(/^(\d{4})-(\d{1,2})-(\d{1,2})/, (_all, year: string, month: string, day: string) =>
      `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`,
    );
  return parseLarkLocalMs(normalized);
}

/** 开始时间：独立字段 → 描述里的「开始时间:」；都没有返回 null，由调用方回退窗口起点 */
function minuteStartedAtOf(
  record: Record<string, unknown>,
  description: string | null,
): number | null {
  const direct = timeOf(record, "start_time", "startTime", "create_time");
  if (direct !== null) {
    return direct;
  }
  const match = description ? MINUTE_START_IN_DESCRIPTION.exec(description) : null;
  return match ? parseMinuteDescriptionTime(match[1] ?? "") : null;
}

/** 所有者：独立字段 → 描述里的「所有者:」 */
function minuteOwnerOf(
  record: Record<string, unknown>,
  description: string | null,
): string | null {
  const direct = str(record, "owner_name", "ownerName", "owner");
  if (direct) {
    return direct;
  }
  const match = description ? MINUTE_OWNER_IN_DESCRIPTION.exec(description) : null;
  return match?.[1]?.trim() || null;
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
    const description = minuteDescriptionOf(record);
    found.push({
      minuteToken,
      title: minuteTitleOf(record, minuteToken),
      startedAt: minuteStartedAtOf(record, description) ?? from,
      ownerName: minuteOwnerOf(record, description),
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
 * - CLI 信封 `{ok:true, identity, data:{...}}` 显式解开后取纪要；
 * - 空数组 / 空对象 / 只有 title 没有产物：返回 null，由调用方当作「确实没内容」跳过；
 * - `ok:false`、`minutes` 存在但不是数组、首元素非空却无已知字段：
 *   形状不认识，抛 lark_unexpected_response。
 */
function minuteRecordOf(payload: unknown): Record<string, unknown> | null {
  return minuteRecordNode(payload, 0);
}

/** 信封最多套三层，超过就是结构不认识，不再继续猜 */
const MAX_MINUTE_ENVELOPE_DEPTH = 3;

function minuteRecordNode(node: unknown, depth: number): Record<string, unknown> | null {
  if (depth > MAX_MINUTE_ENVELOPE_DEPTH) {
    throw new Error("lark_unexpected_response");
  }
  if (Array.isArray(node)) {
    const first: unknown = node[0];
    return first && typeof first === "object" && !Array.isArray(first)
      ? assertMinuteShape(first as Record<string, unknown>)
      : null;
  }
  if (!node || typeof node !== "object") {
    throw new Error("lark_unexpected_response");
  }
  const record = node as Record<string, unknown>;
  // CLI 明确报错：当成「没有内容」会把读取失败伪装成成功
  if (record["ok"] === false) {
    throw new Error("lark_unexpected_response");
  }
  // 键名在已知字段里不代表值可用：`minutes: "oops"` 只会静默产出空结果
  if ("minutes" in record) {
    if (!Array.isArray(record["minutes"])) {
      throw new Error("lark_unexpected_response");
    }
    return minuteRecordNode(record["minutes"], depth + 1);
  }
  if (MINUTE_DETAIL_KEYS.some((key) => key in record)) {
    return assertMinuteShape(record);
  }
  // CLI 信封层：内容在 data 里；data 为空说明确实没取到纪要
  if ("data" in record) {
    const data = record["data"];
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return record["ok"] === true ? null : assertMinuteShape(record);
    }
    return minuteRecordNode(data, depth + 1);
  }
  // 只有信封字段（如 {ok:true}）：CLI 成功但没有内容
  if (record["ok"] === true) {
    return null;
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
  minutes: Array<{
    minuteToken: string;
    title: string;
    startedAt: number;
    ownerName?: string | null;
  }>,
): Promise<RawMinutes[]> {
  const result: RawMinutes[] = [];
  let failures = 0;
  let firstFailureCode: string | null = null;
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
        // 检索阶段从「所有者:」解析到的名字要带下去，否则界面显示不出负责人
        ownerName: minute.ownerName ?? null,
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
      failures += 1;
      firstFailureCode ??= code || "lark_cli_failed";
      continue;
    }
  }
  // 每一条都读失败时不能返回空数组：那会被上层记成「成功 0 条、只是没有行动项」
  if (minutes.length > 0 && result.length === 0 && failures === minutes.length) {
    throw new Error(firstFailureCode ?? "lark_cli_failed");
  }
  return result;
}

/* ---------------- 文档 / 知识库链接读取（多链接来源） ---------------- */

/** 不是可读的飞书文档：非飞书站点、非 https、缺 token、不认识的路径 */
export const SOURCE_UNSUPPORTED = "source_unsupported";
/** 是飞书链接，但类型不支持读正文（多维表格 / 电子表格 / 幻灯片 / 思维笔记 / Meegle 项目） */
export const SOURCE_TYPE_UNSUPPORTED = "source_type_unsupported";

/** 只认飞书 / Lark 文档域：其它站点一律不读，绝不把任意网页当文档抓取 */
const DOC_HOST = /(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/i;
/** Meegle（飞书项目）：已知但不属于文档，明确回「类型不支持」 */
const PROJECT_HOST = /(^|\.)(meegle\.com|project\.feishu\.cn)$/i;
/** 飞书域上已知、但本功能不读正文的资源类型 */
const UNSUPPORTED_DOC_TYPES = new Set([
  "base",
  "sheets",
  "slides",
  "mindnotes",
  "minutes",
  "file",
  "drive",
  "page",
]);
/** 飞书文档 token：字母数字与 _-，长度有限；不接查询串或子路径 */
const DOC_TOKEN = /^[A-Za-z0-9_-]{4,200}$/;

export type DocLinkTarget =
  | { readable: true; token: string; wiki: boolean }
  | { readable: false; code: string };

/**
 * 按 URL 路径识别链接类型，不发任何请求。
 * `/docx/`、`/docs/`、`/wiki/` 才读正文；其余一律给出可识别的不支持码。
 */
export function classifyDocLink(url: string): DocLinkTarget {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { readable: false, code: SOURCE_UNSUPPORTED };
  }
  if (parsed.protocol !== "https:") {
    return { readable: false, code: SOURCE_UNSUPPORTED };
  }
  const host = parsed.hostname;
  if (PROJECT_HOST.test(host)) {
    return { readable: false, code: SOURCE_TYPE_UNSUPPORTED };
  }
  if (!DOC_HOST.test(host)) {
    return { readable: false, code: SOURCE_UNSUPPORTED };
  }
  const [type, token] = parsed.pathname.split("/").filter(Boolean);
  if (type === "docx" || type === "docs" || type === "wiki") {
    return token && DOC_TOKEN.test(token)
      ? { readable: true, token, wiki: type === "wiki" }
      : { readable: false, code: SOURCE_UNSUPPORTED };
  }
  // 飞书上已知的资源类型才说「类型不支持」，不认识的路径按「不支持」处理，绝不猜
  return {
    readable: false,
    code: type && UNSUPPORTED_DOC_TYPES.has(type) ? SOURCE_TYPE_UNSUPPORTED : SOURCE_UNSUPPORTED,
  };
}

export interface FeishuDoc {
  /** 真实文档 token（wiki 链接是解析后的 obj_token） */
  token: string;
  /** 文档标题；读不到时由调用方用来源名兜底 */
  title: string | null;
  /** 已脱敏、已截断的正文；空字符串表示文档确实没有内容 */
  content: string;
}

/** wiki 节点能按文档读的 obj_type；其余类型交给调用方明确报「类型不支持」 */
const WIKI_DOC_TYPES = new Set(["docx", "doc"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 解析 wiki 节点（lark-wiki/references/lark-wiki-node-get.md）：
 * 先拿真实 obj_token 与 obj_type，才能判断这个节点是不是文档。
 * `{ok:false}` 已在 cliJson 里转成失败码，这里只处理结构。
 */
async function fetchWikiNode(
  nodeToken: string,
): Promise<{ objToken: string; objType: string; title: string | null }> {
  const payload = await cliJson(["wiki", "+node-get", "--node-token", nodeToken]);
  const root = asRecord(payload);
  const data = asRecord(root?.["data"]) ?? root;
  const objToken = data ? str(data, "obj_token", "objToken") : null;
  const objType = data ? str(data, "obj_type", "objType") : null;
  if (!objToken || !objType) {
    throw new Error("lark_unexpected_response");
  }
  return { objToken, objType, title: data ? str(data, "title") : null };
}

/**
 * 取 `docs +fetch` 的 document 对象（lark-doc/references/lark-doc-fetch.md）：
 * `{ok:true, identity, data:{document:{document_id, revision_id, content, ...}}}`。
 * 只认这一层；content 不是字符串说明结构不认识，抛错而不是返回空正文。
 */
function documentOf(payload: unknown): Record<string, unknown> {
  const root = asRecord(payload);
  if (!root) {
    throw new Error("lark_unexpected_response");
  }
  const data = asRecord(root["data"]);
  const document = asRecord(data?.["document"]) ?? asRecord(root["document"]);
  if (document) {
    if (typeof document["content"] !== "string") {
      throw new Error("lark_unexpected_response");
    }
    return document;
  }
  // 没有信封、直接返回 document 本体（历史兼容）：必须有 content 且带已知字段
  if (typeof root["content"] === "string" && ("document_id" in root || "revision_id" in root)) {
    return root;
  }
  throw new Error("lark_unexpected_response");
}

/**
 * 读一篇飞书文档 / 知识库文档的正文。
 * - 不可读的链接（非飞书站点 / 类型不支持）抛可识别的不支持码，不发任何请求；
 * - CLI 失败、无权限、未登录、形状不认识都抛归一化错误码，绝不退化成「读到空正文」；
 * - 正文出境前过 sanitizeOutbound 并截断到 4000 字符（带截断标记）。
 */
export async function readFeishuDoc(url: string): Promise<FeishuDoc> {
  const target = classifyDocLink(url);
  if (!target.readable) {
    throw new Error(target.code);
  }
  let token = target.token;
  let nodeTitle: string | null = null;
  if (target.wiki) {
    const node = await fetchWikiNode(target.token);
    if (!WIKI_DOC_TYPES.has(node.objType)) {
      throw new Error(SOURCE_TYPE_UNSUPPORTED);
    }
    token = node.objToken;
    nodeTitle = node.title;
  }
  const payload = await cliJson([
    "docs",
    "+fetch",
    "--doc",
    token,
    // markdown 比 docx xml 更适合喂给模型；标题读不到时由调用方兜底
    "--doc-format",
    "markdown",
  ]);
  const document = documentOf(payload);
  return {
    token,
    title: str(document, "title") ?? nodeTitle,
    content: sanitizeOutbound(str(document, "content") ?? "", OUTBOUND_LINK_MAX_CHARS),
  };
}
