import { Capacitor, registerPlugin } from "@capacitor/core";

interface NotifyAction {
  id: string;
  label: string;
}

interface VelaNotifyPlugin {
  requestPermission(): Promise<{ granted: boolean }>;
  hasPermission(): Promise<{ granted: boolean }>;
  show(options: {
    id: number;
    key: string;
    title: string;
    body: string;
  }): Promise<{ shown: boolean; reason?: string }>;
  showActions(options: {
    id: number;
    key: string;
    title: string;
    body: string;
    actions: NotifyAction[];
  }): Promise<{ shown: boolean; reason?: string }>;
  cancel(options: { id: number }): Promise<void>;
  consumeAction(): Promise<{ id?: number; key?: string; actionId?: string }>;
  addListener(
    event: "notificationAction",
    listener: (data: { id: number; key?: string; actionId: string }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

export interface NotifyAsk {
  id: string;
  title: string;
  body: string;
}

export interface NotifyActionResult {
  askId: string;
  actionId: string;
}

const plugin = registerPlugin<VelaNotifyPlugin>("VelaNotify");
const supported = Capacitor.getPlatform() !== "web";

/** 通知 id 用字符串问询 id 稳定哈希，保证同一条问询覆盖同一条通知。 */
const knownAsks = new Map<number, string>();

function askNotificationId(askId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < askId.length; i += 1) {
    hash ^= askId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 0x7fffffff;
}

function toResult(
  id: number | undefined,
  key: string | undefined,
  actionId: string | undefined,
): NotifyActionResult | null {
  if (typeof actionId !== "string" || !actionId) return null;
  const mapped = typeof id === "number" ? knownAsks.get(id) : undefined;
  return { askId: key || mapped || String(id ?? ""), actionId };
}

/** 申请通知权限；非原生平台或插件缺失时返回 false，不抛错。 */
/** 只查询已有授权，绝不弹出系统对话框（MIUI 会把启动即索权当成敏感权限拦截）。 */
export async function notifyGranted(): Promise<boolean> {
  if (!supported) return false;
  try {
    const result = await plugin.hasPermission();
    return Boolean(result?.granted);
  } catch {
    return false;
  }
}

export async function notifyPermission(): Promise<boolean> {
  if (!supported) return false;
  try {
    const result = await plugin.requestPermission();
    return Boolean(result?.granted);
  } catch {
    return false;
  }
}

/** 弹出一条问询通知；返回是否真的发出去（无权限/被拦截时为 false）。 */
export async function notifyAsk(ask: NotifyAsk): Promise<boolean> {
  if (!supported || !ask.id) return false;
  const id = askNotificationId(ask.id);
  knownAsks.set(id, ask.id);
  try {
    const result = await plugin.show({ id, key: ask.id, title: ask.title, body: ask.body });
    return result?.shown !== false;
  } catch {
    return false;
  }
}

/** 带 1-3 个操作按钮的问询通知（Android 支持；iOS 忽略按钮只发普通通知）。 */
export async function notifyAskActions(ask: NotifyAsk, actions: NotifyAction[]): Promise<boolean> {
  if (!supported || !ask.id || actions.length === 0) return false;
  const id = askNotificationId(ask.id);
  knownAsks.set(id, ask.id);
  try {
    const result = await plugin.showActions({
      id,
      key: ask.id,
      title: ask.title,
      body: ask.body,
      actions: actions.slice(0, 3),
    });
    return result?.shown !== false;
  } catch {
    return false;
  }
}

/** 撤销某条问询的通知（问题已在桌面端回答或过期时调用）。 */
export async function clearAsk(id: string): Promise<void> {
  if (!supported || !id) return;
  try {
    await plugin.cancel({ id: askNotificationId(id) });
  } catch {
    // 插件缺失或通道异常时不打扰用户
  }
}

/** 监听通知按钮点击，返回取消监听的函数。 */
export async function onNotifyAction(
  listener: (action: NotifyActionResult) => void,
): Promise<() => void> {
  if (!supported) return () => {};
  try {
    const handle = await plugin.addListener("notificationAction", (data) => {
      const result = toResult(data?.id, data?.key, data?.actionId);
      if (result) listener(result);
    });
    return () => {
      void handle.remove().catch(() => {});
    };
  } catch {
    return () => {};
  }
}

/** 取走冷启动期间缓存的按钮点击（App 被通知拉起时事件早于 JS 监听）。 */
export async function consumeNotifyAction(): Promise<NotifyActionResult | null> {
  if (!supported) return null;
  try {
    const data = await plugin.consumeAction();
    return toResult(data?.id, data?.key, data?.actionId);
  } catch {
    return null;
  }
}
