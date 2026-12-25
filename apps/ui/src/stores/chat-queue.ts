import { uuid } from "rattail";
import type { ComputedRef, Ref } from "vue";
import { ref } from "vue";

import type { ComposerAttachment, ComposerElementMark, QueuedMessage } from "@/stores/chat-types";

/** 插入队列的依赖：续发使用队列条目，只有手动编辑队列条目才回填输入框 */
export interface MessageQueueOptions {
  input: Ref<string>;
  attachments: Ref<ComposerAttachment[]>;
  elementMarks: Ref<ComposerElementMark[]>;
  isRunning: ComputedRef<boolean>;
  selection?: () => QueuedMessage["selection"];
  send: (item: QueuedMessage, take: () => boolean) => Promise<void>;
}

/** 附件快照拷贝：入队/还原都不引用 composer 现场对象，避免后续编辑互相串改 */
function copyAttachments(list: ComposerAttachment[] | undefined): ComposerAttachment[] {
  return (list ?? []).map((item) => ({ ...item }));
}

/**
 * 运行中插入消息的队列：
 * - 运行中发送 → 入队（输入框顶部展示，可插队/编辑/删除；附件随消息快照保存）
 * - 当前 run 正常结束后按顺序自动续发队首
 */
export function createMessageQueue(options: MessageQueueOptions) {
  const { input, attachments, elementMarks, isRunning, send } = options;
  const queuedMessages = ref<QueuedMessage[]>([]);
  /** 续发调度句柄：避免 done 后重复出队 */
  let dispatchTimer: ReturnType<typeof setTimeout> | null = null;

  /** 运行中插入一条消息（正文 + 附件快照；纯附件消息 text 为空串） */
  function enqueue(
    text: string,
    attachments?: ComposerAttachment[],
    marks?: ComposerElementMark[],
  ): void {
    queuedMessages.value = [
      ...queuedMessages.value,
      {
        id: uuid(),
        ...(options.selection ? { selection: options.selection() } : {}),
        text,
        createdAt: Date.now(),
        ...(attachments?.length ? { attachments: copyAttachments(attachments) } : {}),
        ...(marks?.length ? { elementMarks: marks.map((mark) => ({ ...mark })) } : {}),
      },
    ];
  }

  /** run 正常结束后稍候自动续发队首，给 done 后的 UI 留一拍缓冲 */
  function scheduleDispatch(): void {
    if (dispatchTimer != null) {
      return;
    }
    dispatchTimer = setTimeout(() => {
      dispatchTimer = null;
      const next = queuedMessages.value[0];
      if (next) void dispatch(next.id);
    }, 400);
  }

  async function dispatch(id: string): Promise<void> {
    const item = queuedMessages.value.find((entry) => entry.id === id);
    if (!item || isRunning.value) return;

    // 发送准备可能被切会话或撤回打断。只在实际接收消息时出队。
    await send(item, () => {
      if (!queuedMessages.value.includes(item)) return false;
      remove(id);
      return true;
    });
  }

  /** 编辑排队消息：把条目放回输入框，改完再由用户发送 */
  function edit(id: string): boolean {
    const item = queuedMessages.value.find((entry) => entry.id === id);
    if (!item) return false;
    remove(id);
    input.value = item.text;
    attachments.value = copyAttachments(item.attachments);
    elementMarks.value = item.elementMarks?.map((mark) => ({ ...mark })) ?? [];
    return true;
  }

  function remove(id: string): void {
    queuedMessages.value = queuedMessages.value.filter((entry) => entry.id !== id);
  }

  /** 插队：把该消息移到队列最前，当前 run 结束后最先执行 */
  function promote(id: string): void {
    const index = queuedMessages.value.findIndex((entry) => entry.id === id);
    if (index <= 0) {
      return;
    }
    const item = queuedMessages.value[index];
    queuedMessages.value = [
      item,
      ...queuedMessages.value.filter((entry) => entry.id !== id),
    ];
  }

  /** 清空队列与续发调度（切换/新建会话时） */
  function clear(): void {
    if (dispatchTimer != null) {
      clearTimeout(dispatchTimer);
      dispatchTimer = null;
    }
    queuedMessages.value = [];
  }

  return { queuedMessages, enqueue, scheduleDispatch, dispatch, edit, remove, promote, clear };
}

export type MessageQueue = ReturnType<typeof createMessageQueue>;
