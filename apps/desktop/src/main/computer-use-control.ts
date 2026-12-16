import { randomUUID } from "node:crypto";
import type { ComputerUseSessionState, ComputerUseState, CuaActionResult, CuaAppAction, CuaAppsResult, CuaAppState } from "@vela/shared";

export interface ComputerUseBackend {
  listApps(signal?: AbortSignal): Promise<CuaAppsResult>;
  selectApp(appId: string, signal?: AbortSignal): Promise<CuaAppState>;
  observe(appId: string, signal?: AbortSignal): Promise<CuaAppState>;
  act(appId: string, action: CuaAppAction, signal?: AbortSignal): Promise<CuaAppState>;
}
export interface ComputerUseOwner {
  sessionId: string;
  runId: string;
  title: string;
  onStop?: () => Promise<void> | void;
}
export interface ComputerUseScope {
  beginRun(): void;
  endRun(): void;
  listApps(): Promise<CuaAppsResult>;
  selectApp(appId: string): Promise<CuaAppState>;
  observe(): Promise<CuaAppState>;
  act(action: CuaAppAction): Promise<CuaAppState>;
  stop(): Promise<CuaActionResult>;
  current(): CuaAppState | null;
}
interface Control {
  owner: ComputerUseOwner;
  id: string;
  abort: AbortController;
  active: boolean;
  stopped: boolean;
  requested: boolean;
  appId: string;
  snapshot: CuaAppState | null;
  state: ComputerUseSessionState | null;
  queue: Promise<unknown>;
}

function nextPointer(previous: CuaAppState | null, next: CuaAppState, input?: CuaAppAction) {
  const window = next.window;
  if (!window || previous?.window?.id !== window.id || previous.app?.pid !== next.app?.pid) return;
  let point = previous.pointer;
  if (input?.elementId !== undefined) {
    const box = previous.elements?.find(node => node.id === input.elementId)?.bounds;
    const origin = previous.window.bounds;
    point = box ? { x: box.x - origin.x + box.width / 2, y: box.y - origin.y + box.height / 2 } : undefined;
  } else if (input && ["click", "move", "scroll", "drag"].includes(input.type)) {
    const x = input.type === "drag" ? input.toX : input.x;
    const y = input.type === "drag" ? input.toY : input.y;
    point = x != null && y != null ? { x, y } : undefined;
  }
  if (point && point.x >= 0 && point.y >= 0 && point.x < window.bounds.width && point.y < window.bounds.height) return point;
}

/** Main-process ownership, cancellation and ordering; no native handles cross IPC. */
export class ComputerUseController {
  private enabled = false;
  private controls = new Set<Control>();
  private listeners = new Set<(state: ComputerUseState) => void>();
  private lastError = "";
  private inputQueue: Promise<unknown> = Promise.resolve();

  constructor(private options: {
    backend: ComputerUseBackend;
    capture?: (state: CuaAppState, signal: AbortSignal) => Promise<CuaAppState>;
    operationMs?: number;
  }) {}

  state(): ComputerUseState {
    return { enabled: this.enabled, sessions: [...this.controls].flatMap(control => control.state ? [structuredClone(control.state)] : []),
      ...(this.lastError ? { lastError: this.lastError } : {}) };
  }
  // Only an active lease may request its last thumbnail. Never broadcast window pixels.
  previewState(id: string, previewId: string): CuaAppState | null {
    for (const control of this.controls) {
      if (control.active && control.id === id && control.state?.previewId === previewId) return control.snapshot;
    }
    return null;
  }
  subscribe(listener: (state: ComputerUseState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      void this.stop().catch(() => undefined);
      for (const control of this.controls) this.revoke(control, true);
    }
    this.publish();
  }
  async stop(id?: string, waitForOwner = true): Promise<CuaActionResult> {
    const controls = [...this.controls].filter(control => (control.state || control.requested) && (!id || control.id === id));
    if (id && !controls.length) return { ok: false, error: "该桌面控制已结束，请刷新状态" };
    for (const control of controls) this.revoke(control, true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const completion = Promise.race([
      Promise.allSettled(controls.map(control => Promise.resolve().then(() => control.owner.onStop?.()))),
      new Promise<PromiseSettledResult<void>[]>(resolve => { timer = setTimeout(() => resolve([{ status: "rejected", reason: new Error("取消超时") }]), 10_000); }),
    ]);
    const finish = (results: PromiseSettledResult<unknown>[]): CuaActionResult => {
      clearTimeout(timer);
      if (results.some(result => result.status === "rejected")) {
        this.lastError = "桌面控制已停止，所属会话的取消未确认，请检查会话状态";
        this.publish();
        return { ok: false, error: this.lastError };
      }
      return { ok: true };
    };
    // A worker's stop RPC must return before its owner waits for worker cleanup.
    if (!waitForOwner) { void completion.then(finish); return { ok: true }; }
    return finish(await completion);
  }
  dispose(): void {
    for (const control of this.controls) this.revoke(control, true);
    this.listeners.clear();
  }

  createScope(owner: ComputerUseOwner): ComputerUseScope {
    const control: Control = { owner, id: randomUUID(), abort: new AbortController(), active: false,
      stopped: false, requested: false, appId: "", snapshot: null, state: null, queue: Promise.resolve() };
    const error = (): string | null => !this.enabled ? "Computer Use 已关闭" : control.stopped
      ? "用户已停止本轮桌面控制，请等待新的用户指令" : !control.active ? "该会话的桌面控制已结束" : null;
    const execute = (phase: "observing" | "acting", action: string, operation: (signal: AbortSignal) => Promise<CuaAppState>, exclusive = false, input?: CuaAppAction): Promise<CuaAppState> => {
      const generation = control.id;
      const task = async (): Promise<CuaAppState> => {
        if (control.id !== generation) return { ok: false, error: "旧轮次的桌面操作已失效" };
        const unavailable = error();
        if (unavailable) return { ok: false, error: unavailable };
        if (control.state) { control.state.phase = phase; control.state.action = action; control.state.updatedAt = Date.now(); this.publish(); }
        const abort = new AbortController();
        const signal = AbortSignal.any([control.abort.signal, abort.signal]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let nativeOperation: Promise<CuaAppState> | undefined;
        const interrupted = new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("桌面操作已停止")), { once: true });
          timer = setTimeout(() => abort.abort(), this.options.operationMs ?? 20_000);
        });
        try {
          nativeOperation = operation(signal);
          let next = await Promise.race([nativeOperation, interrupted]);
          if (signal.aborted || control.id !== generation || error()) return { ok: false, error: error() ?? "桌面操作已停止" };
          if (next.ok && next.app && next.app.id !== control.appId) {
            if ([...this.controls].some(other => other !== control && other.active && other.appId === next.app!.id)) {
              next = { ok: false, error: "该应用正由另一个会话控制，请先停止其桌面控制" };
            } else control.appId = next.app.id;
          }
          if (next.ok && this.options.capture) next = await Promise.race([this.options.capture(next, signal), interrupted]);
          if (signal.aborted || control.id !== generation || error()) return { ok: false, error: error() ?? "桌面操作已停止" };
          const pointer = next.ok ? nextPointer(control.snapshot, next, input) : undefined;
          if (control.state) {
            const bounds = next.window?.bounds;
            control.state.pointer = pointer && bounds ? { ...pointer, width: bounds.width, height: bounds.height } : undefined;
            control.state.previewId = next.ok && next.path ? randomUUID() : undefined;
          }
          if (pointer) next.pointer = pointer;
          control.snapshot = next.ok ? next : null;
          if (next.app && control.state) control.state.app = next.app;
          if (!next.ok) this.lastError = next.error ?? "无法验证桌面操作结果";
          else this.lastError = "";
          return next;
        } catch (cause) {
          if (control.id !== generation) return { ok: false, error: "旧轮次的桌面操作已失效" };
          control.snapshot = null;
          if (control.state) { delete control.state.pointer; delete control.state.previewId; }
          if (control.abort.signal.aborted) return { ok: false, error: error() ?? "桌面操作已停止" };
          this.lastError = abort.signal.aborted ? "桌面操作超时，本轮控制已停止" : cause instanceof Error ? cause.message : "桌面操作失败";
          if (abort.signal.aborted && control.active) void this.stop(control.id);
          return { ok: false, error: this.lastError };
        } finally {
          clearTimeout(timer);
          // Allow the killed helper's mouse/key release to finish before another app gets input.
          if (signal.aborted && nativeOperation) {
            let releaseTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([nativeOperation.catch(() => undefined), new Promise<void>(resolve => {
              releaseTimer = setTimeout(resolve, 2_000);
            })]);
            clearTimeout(releaseTimer);
          }
          if (control.id === generation && control.state) { control.state.phase = "waiting"; control.state.updatedAt = Date.now(); }
          this.publish();
        }
      };
      const pending = control.queue.then(() => {
        if (!exclusive) return task();
        const input = this.inputQueue.then(task);
        this.inputQueue = input;
        return input;
      });
      control.queue = pending;
      return pending;
    };
    return {
      beginRun: () => {
        if (control.stopped) return;
        this.revoke(control, false);
        control.id = randomUUID(); control.abort = new AbortController(); control.active = true;
        this.controls.add(control);
      },
      endRun: () => this.revoke(control, false),
      listApps: async () => {
        const unavailable = error();
        if (unavailable) return { ok: false, apps: [], error: unavailable };
        const generation = control.id;
        try {
          const result = await this.options.backend.listApps(control.abort.signal);
          return error() || control.id !== generation ? { ok: false, apps: [], error: error() ?? "旧轮次的桌面控制已结束" } : result;
        }
        catch (cause) { return { ok: false, apps: [], error: cause instanceof Error ? cause.message : "无法列出应用" }; }
      },
      selectApp: async appId => {
        if (typeof appId !== "string" || !appId.trim() || appId.length > 1024) return { ok: false, error: "请选择有效的应用" };
        const unavailable = error();
        if (unavailable) return { ok: false, error: unavailable };
        control.requested = true;
        const generation = control.id;
        return execute("observing", "selectApp", async signal => {
          const listed = await this.options.backend.listApps(signal);
          if (signal.aborted || error() || control.id !== generation) return { ok: false, error: "旧轮次的应用选择已取消" };
          const match = listed.apps.find(app => app.id === appId || app.name.toLowerCase() === appId.toLowerCase());
          const canonical = match?.id ?? appId;
          if ([...this.controls].some(other => other !== control && other.active && other.appId === canonical))
            return { ok: false, error: "该应用正由另一个会话控制，请先停止其桌面控制" };
          control.appId = canonical; control.snapshot = null;
          const now = Date.now();
          control.state = { id: control.id, sessionId: owner.sessionId, runId: owner.runId, title: owner.title.slice(0, 160),
            app: match ?? { id: canonical, name: canonical }, phase: "observing", action: "selectApp", startedAt: now, updatedAt: now };
          this.publish();
          return this.options.backend.selectApp(canonical, signal);
        }, true);
      },
      observe: () => control.appId ? execute("observing", "observe", signal => this.options.backend.observe(control.appId, signal))
        : Promise.resolve({ ok: false, error: "请先使用 cuaSelectApp 选择目标应用" }),
      act: action => !action || typeof action !== "object" ? Promise.resolve({ ok: false, error: "无效的桌面操作" }) : execute("acting", action.type, async signal => {
        if (!control.appId || !control.snapshot?.snapshotId) return { ok: false, error: "请先观察目标应用再操作" };
        if (action.snapshotId !== control.snapshot.snapshotId) return { ok: false, error: "界面快照已过期，请重新观察目标应用" };
        return this.options.backend.act(control.appId, action, signal);
      }, true, action),
      stop: () => this.stop(control.id, false),
      current: () => control.snapshot,
    };
  }

  private revoke(control: Control, stopped: boolean): void {
    control.active = false; control.stopped ||= stopped;
    control.abort.abort(); control.state = null; control.snapshot = null; control.appId = "";
    control.requested = false;
    this.controls.delete(control);
    this.publish();
  }
  private publish(): void {
    const state = this.state();
    for (const listener of this.listeners) {
      try { listener(state); } catch { console.warn("[computer-use] 状态通知失败"); }
    }
  }
}
