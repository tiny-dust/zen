import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { parseChatListNames } from "./gateway";

const execFileAsync = promisify(execFile);

/**
 * bot 所在群的 chat_id → 群名（`lark-cli im +chat-list` 一次拉全量）。
 * 群消息事件本身只带 chat_id，没有群名；这里做一次解析并缓存到网关。
 * 失败（未授予 im:chat:read / 网络）静默返回空表：浮层退化为只显示正文。
 */
export async function fetchChatNames(cliPath: string): Promise<Map<string, string>> {
  try {
    const { stdout } = await execFileAsync(
      cliPath,
      ["im", "+chat-list", "--as", "bot", "--page-all", "--format", "json"],
      { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
    );
    return parseChatListNames(JSON.parse(String(stdout)) as unknown);
  } catch {
    return new Map();
  }
}
