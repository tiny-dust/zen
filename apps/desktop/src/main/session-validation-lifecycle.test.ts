import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  release: vi.fn(async (_id: string): Promise<void> => undefined),
  query: vi.fn((_id: string) => [{ id: "A" }, { id: "B" }, { id: "side" }, { id: "foreign" }]),
  deleteSession: vi.fn(),
  deleteWorkspace: vi.fn(),
  move: vi.fn(),
  owned: true,
  readHistory: vi.fn(),
  append: vi.fn(),
  trim: vi.fn(),
  clearHistory: vi.fn(),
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
  getSession: state.readHistory,
  getSessionHistory: (id: string) => state.owned && id === "A" ? { session: { id }, messages: [] } : undefined,
  getSessionRecord: (id: string) => state.owned && id !== "foreign" ? { id, workspaceId: "workspace-A" } : undefined,
  hasSession: (id: string) => state.owned && id !== "foreign",
  appendMessage: state.append,
  trimMessagesFrom: state.trim,
  clearSessionModelHistory: state.clearHistory,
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
  state.readHistory.mockReset();
  state.append.mockClear();
  state.trim.mockClear();
  state.clearHistory.mockClear();
  state.handlers.clear();
  registerSessionIpc();
});

async function invoke(channel: string, ...args: unknown[]) {
  return state.handlers.get(channel)?.(null, ...args);
}

describe("session validation lifecycle IPC", () => {
  it("only returns the authorized compact history without loading task lists", async () => {
    expect(await invoke("session:history", "foreign")).toBeNull();
    expect(await invoke("session:history", "A")).toEqual({ session: { id: "A" }, messages: [] });
    expect(state.readHistory).not.toHaveBeenCalled();
  });

  it("checks append and trim ownership without reading the transcript again", async () => {
    const message = { id: "m", role: "assistant", content: "example", createdAt: 3 };
    expect(await invoke("session:append-message", "foreign", message)).toMatchObject({ ok: false });
    expect(await invoke("session:trim-messages", "foreign", 3)).toMatchObject({ ok: false });
    expect(await invoke("session:append-message", "A", message)).toEqual({ ok: true });
    expect(await invoke("session:trim-messages", "A", 3)).toEqual({ ok: true });
    expect(state.append.mock.calls).toEqual([["A", message]]);
    expect(state.trim.mock.calls).toEqual([["A", 3]]);
    expect(state.clearHistory.mock.calls).toEqual([["A"]]);
    expect(state.readHistory).not.toHaveBeenCalled();

    const snapshot = { session: { id: "A" }, messages: [message], taskLists: [] };
    state.readHistory.mockReturnValueOnce(snapshot);
    expect(await invoke("session:open", "A")).toEqual(snapshot);
    expect(state.readHistory).toHaveBeenCalledWith("A");
  });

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
