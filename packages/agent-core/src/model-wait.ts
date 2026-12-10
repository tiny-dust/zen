/** 模型无输出上限；只计算等待模型的空闲时间，不限制整轮任务/长命令/用户等待。 */
export const MODEL_IDLE_TIMEOUT_MS = 4 * 60_000;

export class ModelIdleError extends Error {
  constructor() {
    super("模型响应超时：长时间未收到响应，请重试或检查供应商连接");
    this.name = "ModelIdleError";
  }
}

/** 在底层忽略 abort、next() 永不 resolve 时也能结束调用方的等待。 */
export class ModelWait {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private busy = 0;
  private stopped = false;
  private rejectWait!: (error: Error) => void;
  private readonly interrupted = new Promise<never>((_, reject) => { this.rejectWait = reject; });
  private readonly onAbort = () => this.rejectWait(new Error("模型等待已取消"));

  constructor(private readonly signal: AbortSignal, private readonly idleMs = MODEL_IDLE_TIMEOUT_MS) {
    // 即使调用方尚未进入 wait，也不会产生未处理的 rejection。
    void this.interrupted.catch(() => {});
    signal.addEventListener("abort", this.onAbort, { once: true });
    if (signal.aborted) this.onAbort();
    this.touch();
  }

  touch(): void {
    clearTimeout(this.timer);
    if (!this.stopped && this.busy === 0) {
      this.timer = setTimeout(() => this.rejectWait(new ModelIdleError()), this.idleMs);
    }
  }

  /** 只在工具实际执行期间暂停计时；生成工具参数仍属于模型响应。 */
  suspend(): () => void {
    this.busy += 1;
    clearTimeout(this.timer);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.busy -= 1;
      this.touch();
    };
  }

  wait<T>(promise: PromiseLike<T>): Promise<T> {
    return Promise.race([promise, this.interrupted]);
  }

  dispose(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.signal.removeEventListener("abort", this.onAbort);
  }
}
