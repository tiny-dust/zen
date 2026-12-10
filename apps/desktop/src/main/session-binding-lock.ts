/** Source/workcopy configuration must never race another configuration for the same session. */
const changes = new Map<string, Promise<unknown>>();
export function withSessionBindingChange<T>(
  sessionId: string,
  action: () => Promise<T>,
): Promise<T> {
  if (changes.has(sessionId))
    return Promise.reject(new Error("会话工作目录正在配置，请稍后重试"));
  const operation = Promise.resolve()
    .then(action)
    .finally(() => changes.delete(sessionId));
  changes.set(sessionId, operation);
  return operation;
}
export async function waitForSessionBindingChange(
  sessionId: string,
): Promise<void> {
  await changes.get(sessionId);
}
