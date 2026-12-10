import type { DiscussionAgentBridge, DiscussionAgentInput, DiscussionAgentOutcome } from "./agent-config";

// 3轮 × ceil(5成员/3并发) × 120s + 120s总结，留60s传输余量。所有等待有界。
const DISCUSSION_DEADLINE_MS = 15 * 60_000;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("讨论等待已中断")); return; }
    const abort = () => { clearTimeout(timer); reject(new Error("讨论等待已中断")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** 长讨论分成短RPC轮询；等待时worker仍响应心跳、取消与其他会话。 */
export async function runTeamDiscussion(
  bridge: DiscussionAgentBridge,
  input: DiscussionAgentInput,
  signal?: AbortSignal,
  progress?: (text: string) => void,
): Promise<DiscussionAgentOutcome> {
  if (!bridge.start || !bridge.status) {
    if (!bridge.run) throw new Error("讨论服务不可用");
    return bridge.run(input);
  }
  if (signal?.aborted) throw new Error("讨论等待已中断");
  const started = Date.now();
  const { id } = await bridge.start(input);
  let completed = false;
  let lastProgress = 0;
  let failure: unknown;
  try {
    while (Date.now() - started < DISCUSSION_DEADLINE_MS) {
      if (signal?.aborted) throw new Error("讨论等待已中断");
      const result = await bridge.status(id);
      if (result.done) {
        completed = true;
        if (!result.outcome) throw new Error("讨论结束但缺少结果");
        return result.outcome;
      }
      if (Date.now() - lastProgress >= 10_000) {
        progress?.(`团队讨论进行中（${result.status}），可随时停止`);
        lastProgress = Date.now();
      }
      await delay(1000, signal);
    }
    throw new Error("团队讨论超过15分钟，本次讨论已停止，已有发言保留");
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (!completed) {
      try { await bridge.cancel?.(id); }
      catch (cleanupError) {
        const original = failure instanceof Error ? failure.message : String(failure ?? "讨论等待终止");
        const cleanup = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new AggregateError([failure, cleanupError], `${original}；讨论停止未确认：${cleanup}`);
      }
    }
  }
}
