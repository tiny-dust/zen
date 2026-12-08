/**
 * 来源显示名：只放「谁私聊我 / 哪个群」，绝不放 open_id / chat_id。
 *
 * 单独成文件是为了让读取层（read.ts）与整理层（collector.ts）共用同一套规则，
 * 也让测试可以单独替换读取实现而不影响这里的判定。
 */

/** 私聊对方名缺失时的显式兜底 */
export const UNKNOWN_DM_NAME = "未知私聊对象";
/** 群名缺失时的显式兜底 */
export const UNKNOWN_GROUP_NAME = "未知群聊";

/** 飞书标识前缀：oc_ 群、ou_/on_ 用户、om_ 消息、cli_ 应用 */
const LARK_ID_PATTERN = /^(oc|ou|on|om|cli)_[A-Za-z0-9_-]+$/i;

/** 是不是飞书标识（而不是人名 / 群名） */
export function isChatIdentifier(value: string): boolean {
  return LARK_ID_PATTERN.test(typeof value === "string" ? value.trim() : "");
}

/** 显示名：去空白后为空、或本身就是 ID 时返回 null，交给调用方用「未知…」兜底 */
export function displayNameOf(value: string | null | undefined): string | null {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || isChatIdentifier(name)) {
    return null;
  }
  return name;
}
