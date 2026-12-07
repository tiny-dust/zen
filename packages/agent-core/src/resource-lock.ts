/** 独占资源种类：写文件 / 终端 / 浏览器 */
export type LockLabel = "write" | "terminal" | "browser";

/** 等锁阶段被取消时的错误信息（上层/工具有依赖此文案） */
export const LOCK_ABORT_MESSAGE = "已中断（暂停或取消），等待资源锁时被取消";

/**
 * 工作区写/终端/浏览器互斥：串行化独占资源，降低多 Agent 写竞争。
 *
 * ## 排队与取消语义
 * - 等待锁期间 abort：立即 reject（不执行 fn），但**队位保持**——后继仍要等前一个
 *   持锁者 settle 才放行，不会越过仍在工作的持锁者（否则取消一个排队者就等于
 *   让后面的人插队到持锁者身边并发写）。
 * - 持锁执行中 abort：只把中止转给 fn 的 signal，**等 fn settle 之后**才释放锁并放行
 *   队列。不做「用 race 假装释放」：持锁者可能还在写盘/跑命令，提前放行就是并发写。
 * - 因此「排队可被打断」这个设计目标靠等待者自身 reject 达成，而不是靠提前放锁；
 *   卡死的持锁任务不会让取消按钮失灵，只是不会把资源转交出去。
 * - release 幂等；abort 监听在等待结束 / 任务结束后移除（长持有者不累积监听器）。
 */
export class ResourceLock {
  /** 队尾：新任务等这个 promise settle 才轮到它 */
  private tail: Promise<void> = Promise.resolve();
  private holder: string | null = null;
  /** 持有者令牌：同 ownerId 重复进入或迟到 release 都不会误清空的当前持有者 */
  private holderToken = 0;
  private tokenSeq = 0;
  private lastLabel: LockLabel | null = null;

  get currentHolder(): string | null {
    return this.holder;
  }

  /**
   * 排队执行独占任务。
   * @param signal 等待锁阶段可被打断；持锁阶段仅把中止转发给 fn 的 signal（不提前放锁）。
   */
  async run<T>(
    ownerId: string,
    label: LockLabel,
    fn: (signal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const predecessor = this.tail;
    // 本任务的后继要等 gate 打开；gate 只在本任务真正结束（或确认放弃执行且前序已结束）时开
    let released = false;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      openGate();
    };
    this.tail = gate;

    const acquired = await this.waitForTurn(predecessor, signal, release);
    if (!acquired) {
      throw new Error(LOCK_ABORT_MESSAGE);
    }

    const token = ++this.tokenSeq;
    this.holder = ownerId;
    this.holderToken = token;
    this.lastLabel = label;
    this.onHold?.(ownerId, label);

    // fn 拿到的是本锁转发的中止信号：abort 只通知执行方，锁的释放仍由 fn settle 决定
    const exec = new AbortController();
    const forwardAbort = () => exec.abort();
    if (signal?.aborted) {
      exec.abort();
    } else {
      signal?.addEventListener("abort", forwardAbort, { once: true });
    }
    try {
      return await fn(exec.signal);
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
      if (this.holderToken === token) {
        this.holder = null;
        this.lastLabel = null;
        this.onHold?.(null, null);
      }
      release();
    }
  }

  /**
   * 等轮到自己。
   * @returns true 拿到执行权；false 等待期间被 abort（此时 fn 不执行，gate 待前序结束后打开）
   */
  private async waitForTurn(
    predecessor: Promise<void>,
    signal: AbortSignal | undefined,
    release: () => void,
  ): Promise<boolean> {
    if (!signal) {
      await predecessor;
      return true;
    }
    if (signal.aborted) {
      // 未上车：保持队位，前序真正结束后才放行后继（后继不得越过仍在工作的持锁者）
      void predecessor.then(release, release);
      return false;
    }
    let onAbort!: () => void;
    const aborted = new Promise<false>((resolve) => {
      onAbort = () => resolve(false);
    });
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const acquired = await Promise.race([predecessor.then(() => true as const), aborted]);
      if (!acquired) {
        void predecessor.then(release, release);
      }
      return acquired;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** 资源占用变化回调（UI 可展示 busyResource） */
  onHold: ((ownerId: string | null, label: LockLabel | null) => void) | null = null;
}
