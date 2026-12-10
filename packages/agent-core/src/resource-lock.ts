/** 独占资源种类：写文件 / 终端 / 浏览器 */
export type LockLabel = "write" | "terminal" | "browser";

/** 等锁阶段被取消时的错误信息（上层/工具有依赖此文案） */
export const LOCK_ABORT_MESSAGE = "已中断（暂停或取消），等待资源锁时被取消";

/** 等锁默认上限：持锁者卡死时调用方不能无限挂起（传 0 关闭上限） */
export const DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS = 300_000;

/** 等锁超时错误：code 供上层/UI 区分，消息只带 label 与 ownerId（不含业务内容） */
export class LockTimeoutError extends Error {
  readonly code = "lock_timeout";
  readonly label: LockLabel;
  readonly holder: string | null;
  readonly waitedMs: number;
  readonly limitMs: number;

  constructor(label: LockLabel, holder: string | null, waitedMs: number, limitMs: number) {
    super(
      `等待资源锁超时（lock_timeout）：${label} 被 ${holder ?? "未知持有者"} 占用，` +
        `已等待 ${Math.round(waitedMs / 1000)}s（上限 ${Math.round(limitMs / 1000)}s）`,
    );
    this.name = "LockTimeoutError";
    this.label = label;
    this.holder = holder;
    this.waitedMs = waitedMs;
    this.limitMs = limitMs;
  }
}

export interface LockRunOptions {
  /** 等锁上限（ms）：默认 5 分钟，传 0 关闭上限（持锁者卡死时调用方会无限等） */
  acquireTimeoutMs?: number;
  /**
   * 等锁状态回调（只在确实排队时触发）：true = 开始等锁，false = 已拿到锁。
   * info.holder 是排队那一刻的持有者 ownerId。
   */
  onWait?: (waiting: boolean, info: { holder: string | null; waitedMs: number }) => void;
}

/**
 * 工作区写/终端/浏览器互斥：串行化独占资源，降低多 Agent 写竞争。
 *
 * ## 排队与取消语义
 * - 等待锁期间 abort：立即 reject（不执行 fn），但**队位保持**——后继仍要等前一个
 *   持锁者 settle 才放行，不会越过仍在工作的持锁者（否则取消一个排队者就等于
 *   让后面的人插队到持锁者身边并发写）。
 * - 等待锁期间超上限（acquireTimeoutMs，默认 5 分钟）：同样立即 reject，同样保持
 *   队位。没有上限时，持锁者卡死（工具永不 settle）会让所有后续独占工具永久挂起，
 *   会话表现为「运行中」再无下文。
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
  /** 未完成任务数（持锁 + 排队）：进入时 >0 即「确实在排队」，用于等锁可见性 */
  private pending = 0;

  get currentHolder(): string | null {
    return this.holder;
  }

  /**
   * 排队执行独占任务。
   * @param signal 等待锁阶段可被打断；持锁阶段仅把中止转发给 fn 的 signal（不提前放锁）。
   * @param options 等锁上限与等锁状态回调（见 LockRunOptions）。
   */
  async run<T>(
    ownerId: string,
    label: LockLabel,
    fn: (signal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    options?: LockRunOptions,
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
      this.pending -= 1;
      openGate();
    };
    this.tail = gate;

    // 进入时已有未完成任务才算「确实排队」；锁空闲时零回调噪音
    const queued = this.pending > 0;
    const queueHolder = this.holder;
    this.pending += 1;
    const waitStartedAt = Date.now();
    if (queued) {
      try {
        options?.onWait?.(true, { holder: queueHolder, waitedMs: 0 });
      } catch (error) {
        // 通知失败也要保留队位；前序尚未结束时不能让后继越过它。
        void predecessor.then(release, release);
        throw error;
      }
    }

    const limitMs = options?.acquireTimeoutMs ?? DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS;
    const outcome = await this.waitForTurn(predecessor, signal, release, limitMs);
    if (outcome !== "acquired") {
      const waitedMs = Date.now() - waitStartedAt;
      if (outcome === "timeout") {
        // 只记 label / holder / 时长：不打印命令或文件内容
        console.warn(
          `[resource-lock] 等锁超时 label=${label} holder=${this.holder ?? "unknown"} ` +
            `owner=${ownerId} waited=${waitedMs}ms limit=${limitMs}ms`,
        );
        throw new LockTimeoutError(label, this.holder, waitedMs, limitMs);
      }
      throw new Error(LOCK_ABORT_MESSAGE);
    }
    if (queued) {
      try {
        options?.onWait?.(false, { holder: null, waitedMs: Date.now() - waitStartedAt });
      } catch (error) {
        release();
        throw error;
      }
    }

    const token = ++this.tokenSeq;
    this.holder = ownerId;
    this.holderToken = token;
    this.lastLabel = label;

    // fn 拿到的是本锁转发的中止信号：abort 只通知执行方，锁的释放仍由 fn settle 决定
    const exec = new AbortController();
    const forwardAbort = () => exec.abort();
    if (signal?.aborted) {
      exec.abort();
    } else {
      signal?.addEventListener("abort", forwardAbort, { once: true });
    }
    try {
      this.onHold?.(ownerId, label);
      return await fn(exec.signal);
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
      try {
        if (this.holderToken === token) {
          this.holder = null;
          this.lastLabel = null;
          this.onHold?.(null, null);
        }
      } finally {
        release();
      }
    }
  }

  /**
   * 等轮到自己。
   * @returns acquired 拿到执行权；aborted 等待期间被取消；timeout 等待超过上限。
   *   后两者都不执行 fn，且队位保持（gate 待前序结束后打开），后继不会越过持锁者。
   */
  private async waitForTurn(
    predecessor: Promise<void>,
    signal: AbortSignal | undefined,
    release: () => void,
    acquireTimeoutMs: number,
  ): Promise<"acquired" | "aborted" | "timeout"> {
    if (signal?.aborted) {
      // 未上车：保持队位，前序真正结束后才放行后继（后继不得越过仍在工作的持锁者）
      void predecessor.then(release, release);
      return "aborted";
    }

    let abortListener: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const racers: Array<Promise<"acquired" | "aborted" | "timeout">> = [
      predecessor.then(() => "acquired" as const),
    ];
    if (signal) {
      let resolveAbort: (() => void) | null = null;
      racers.push(
        new Promise<"aborted">((resolve) => {
          resolveAbort = () => resolve("aborted");
        }),
      );
      abortListener = () => resolveAbort?.();
      signal.addEventListener("abort", abortListener, { once: true });
    }
    if (acquireTimeoutMs > 0) {
      racers.push(
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), acquireTimeoutMs);
        }),
      );
    }
    try {
      const outcome = await Promise.race(racers);
      if (outcome !== "acquired") {
        void predecessor.then(release, release);
      }
      return outcome;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      if (abortListener) {
        signal?.removeEventListener("abort", abortListener);
      }
    }
  }

  /** 资源占用变化回调（UI 可展示 busyResource） */
  onHold: ((ownerId: string | null, label: LockLabel | null) => void) | null = null;
}
