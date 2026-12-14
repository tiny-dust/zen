import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  record: { id: "run-1", session_id: "session-1", status: "running", detail: null as string | null, created_at: Date.now(), snapshot: { graph: { nodes: [] }, nodeSettings: {}, budgets: { maxWallMs: 60_000 } } },
  engine: vi.fn(),
  release: vi.fn(async (_id: string): Promise<{ ok: true; value: undefined }> => ({ ok: true, value: undefined })),
}));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => state.handlers.set(name, handler) } }));
vi.mock("@vela/agent-core", () => ({ runWorkflow: state.engine }));
vi.mock("./model-api", () => ({}));
vi.mock("./model-db", () => ({ listProviders: async () => [] }));
vi.mock("./workspace-db", () => ({ getSession: () => ({ session: { id: "session-1" } }) }));
vi.mock("./workflow-effects", () => ({ MAX_EFFECT_TIMEOUT_MS: 120_000, createWorkflowEffectRunner: async () => ({ run: async () => "protected" }) }));
vi.mock("./managed-services-ipc", () => ({ releaseManagedRunServices: state.release }));
vi.mock("./workflow-store", () => ({
  workflowJournal: {},
  recoverWorkflowRuns: () => undefined,
  createWorkflowRun: () => state.record,
  getWorkflowRun: () => state.record,
  pendingEffectStep: () => ({ run: state.record, node: { id: "tool-1", type: "tool" }, before: { key: "tool-key" }, output: undefined }),
  recordWorkflowOutput: () => undefined,
  commitPersistedEffectOutput: () => undefined,
  updateWorkflowRun: (_id: string, status: string, detail: string | null = null) => { state.record.status = status; state.record.detail = detail; },
}));
import { isWorkflowSessionActive, registerWorkflowIpc } from "./workflow-ipc";

beforeEach(() => {
  state.handlers.clear();
  state.record.status = "running";
  state.record.detail = null;
  state.record.created_at = Date.now();
  state.engine.mockReset();
  state.release.mockReset().mockResolvedValue({ ok: true, value: undefined });
  registerWorkflowIpc(() => false);
});

const invoke = (name: string, ...args: unknown[]) => state.handlers.get(name)?.(null, ...args);

describe("workflow validation lifecycle", () => {
  it.each(["completed", "pending-review", "failed"])("awaits guard and service release before publishing %s", async status => {
    state.engine.mockResolvedValue({ status });
    let finish = () => {};
    state.release.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, value: undefined }); }));
    invoke("workflow:start", "workflow-1", "session-1");
    await vi.waitFor(() => expect(state.release).toHaveBeenCalledWith("run-1"));
    try {
      expect(state.record.status).toBe("running");
      expect(isWorkflowSessionActive("session-1")).toBe(true);
    } finally {
      finish();
      await vi.waitFor(() => expect(isWorkflowSessionActive("session-1")).toBe(false));
    }
    expect(state.record.status).toBe(status);
  });

  it("releases after engine failure and when cancelling a suspended run", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    state.engine.mockRejectedValueOnce(new Error("engine failed"));
    invoke("workflow:start", "workflow-1", "session-1");
    await vi.waitFor(() => expect(isWorkflowSessionActive("session-1")).toBe(false));
    expect(state.release).toHaveBeenCalledWith("run-1");
    expect(state.record.status).toBe("failed");
    state.record.status = "pending-review";
    await invoke("workflow:cancel", "run-1", "session-1");
    expect(state.release).toHaveBeenCalledTimes(2);
    expect(state.record.status).toBe("cancelled");
    error.mockRestore();
  });

  it("keeps retry marked active until its validation and temporary services settle", async () => {
    state.record.status = "pending-review";
    let finish = () => {};
    state.release.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, value: undefined }); }));
    await invoke("workflow:review", "run-1", "retry", "retry:run-1", "session-1");
    await vi.waitFor(() => expect(state.release).toHaveBeenCalledWith("run-1"));
    try {
      expect(state.record.detail).toContain("Retrying");
      expect(isWorkflowSessionActive("session-1")).toBe(true);
    } finally {
      finish();
      await vi.waitFor(() => expect(isWorkflowSessionActive("session-1")).toBe(false));
    }
    expect(state.record.detail).toContain("Retry committed");
  });

  it("waits for active cancellation to release protection before showing cancelled", async () => {
    state.engine.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true });
    }));
    invoke("workflow:start", "workflow-1", "session-1");
    await vi.waitFor(() => expect(state.engine).toHaveBeenCalledOnce());
    await invoke("workflow:cancel", "run-1", "session-1");
    await vi.waitFor(() => expect(isWorkflowSessionActive("session-1")).toBe(false));
    expect(state.release).toHaveBeenCalledWith("run-1");
    expect(state.record.status).toBe("cancelled");
  });
});
