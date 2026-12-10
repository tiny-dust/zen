import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  release: vi.fn(async (_id: string): Promise<void> => undefined),
  query: vi.fn((_id: string) => [{ id: "A" }, { id: "B" }, { id: "side" }, { id: "foreign" }]),
  deleteSession: vi.fn(),
  deleteWorkspace: vi.fn(),
  move: vi.fn(),
  owned: true,
}));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => state.handlers.set(name, handler) } }));
vi.mock("./workspace-control", () => ({}));
vi.mock("./managed-services-ipc", () => ({ releaseManagedValidation: state.release, releaseManagedSessionServices: async () => ({ ok: true }) }));
vi.mock("./workspace-workcopies", () => ({ hasAggregateSessionWorkcopy: () => false, hasAggregateWorkcopyInWorkspace: () => false }));
vi.mock("./session-worktree", () => ({ getSessionWorktree: () => null, hasWorktreeInWorkspace: () => false }));
vi.mock("./dialog-safe", () => ({}));
vi.mock("./model-api", () => ({}));
vi.mock("./model-db-connection", () => ({ getDb: () => ({ prepare: (sql: string) => {
  expect(sql).toBe("SELECT id FROM chat_sessions WHERE workspace_id = ?");
  return { all: state.query };
} }) }));
vi.mock("./session-export", () => ({}));
vi.mock("./workspace-db", () => ({
  getSession: (id: string) => state.owned && id !== "foreign" ? { session: { id, workspaceId: "workspace-A" } } : undefined,
  listWorkspaceGroups: () => [{ id: "workspace-A", sessions: [{ id: "A" }, { id: "B" }] }, { id: "workspace-B", sessions: [{ id: "C" }] }],
  deleteSession: state.deleteSession,
  deleteWorkspace: state.deleteWorkspace,
  setSessionWorkspace: state.move,
}));
import { registerSessionIpc } from "./session-ipc";

beforeEach(() => {
  state.owned = true;
  state.release.mockReset().mockResolvedValue(undefined);
  state.deleteSession.mockReset();
  state.deleteWorkspace.mockReset();
  state.move.mockReset();
  state.query.mockClear();
  state.handlers.clear();
  registerSessionIpc();
});

async function invoke(channel: string, ...args: unknown[]) {
  return state.handlers.get(channel)?.(null, ...args);
}

describe("session validation lifecycle IPC", () => {
  it("awaits validation release before deleting or moving an owned session", async () => {
    let finish = () => {};
    state.release.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const deletion = invoke("session:delete", "A");
    expect(state.release).toHaveBeenCalledWith("A");
    expect(state.deleteSession).not.toHaveBeenCalled();
    finish(); await deletion;
    expect(state.deleteSession).toHaveBeenCalledWith("A");
    await invoke("session:set-workspace", "A", "workspace-B");
    expect(state.release).toHaveBeenCalledTimes(2);
    expect(state.move).toHaveBeenCalledWith("A", "workspace-B");
  });

  it("workspace deletion clears its owned main and side chats", async () => {
    await invoke("workspace:delete", "workspace-A");
    expect(state.release.mock.calls).toEqual([["A"], ["B"], ["side"]]);
    expect(state.query).toHaveBeenCalledWith("workspace-A");
    expect(state.deleteWorkspace).toHaveBeenCalledWith("workspace-A");
    expect(state.release.mock.invocationCallOrder[2] ?? Infinity).toBeLessThan(state.deleteWorkspace.mock.invocationCallOrder[0] ?? 0);
  });

  it("does not release another owner's validation or an unchanged workspace binding", async () => {
    await invoke("session:set-workspace", "A", "workspace-A");
    expect(state.release).not.toHaveBeenCalled();
    state.owned = false;
    await invoke("session:delete", "A");
    await invoke("session:set-workspace", "A", "workspace-B");
    expect(state.release).not.toHaveBeenCalled();
    expect(state.deleteSession).not.toHaveBeenCalled();
  });
});
