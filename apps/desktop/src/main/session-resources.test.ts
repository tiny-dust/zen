import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ archive: vi.fn(), release: vi.fn(), validation: vi.fn() }));
vi.mock("./workspace-db", () => ({ setSessionArchived: state.archive, getSession: () => ({ session: { id: "A" } }) }));
vi.mock("./managed-services-ipc", () => ({
  releaseManagedSessionServices: state.release,
  releaseManagedValidation: state.validation,
}));
import { archiveSessionWithResources } from "./session-resources";
beforeEach(() => {
  state.archive.mockReset();
  state.release.mockReset();
  state.validation.mockReset().mockResolvedValue(undefined);
});
describe("archive shared session resources", () => {
  it("awaits lease release before archiving and propagates cleanup failure", async () => {
    state.release.mockResolvedValue({
      ok: false,
      error: "cleanup unconfirmed",
    });
    await expect(archiveSessionWithResources("A", true)).rejects.toThrow(
      "cleanup unconfirmed",
    );
    expect(state.archive).not.toHaveBeenCalled();
    state.release.mockResolvedValue({ ok: true, value: undefined });
    await archiveSessionWithResources("A", true);
    expect(state.validation).toHaveBeenCalledWith("A");
    expect(state.validation.mock.invocationCallOrder[0] ?? Infinity).toBeLessThan(state.archive.mock.invocationCallOrder[0] ?? 0);
    expect(state.archive).toHaveBeenCalledWith("A", true);
  });
  it("unarchive does not disturb other session consumers", async () => {
    await archiveSessionWithResources("A", false);
    expect(state.release).not.toHaveBeenCalled();
    expect(state.validation).not.toHaveBeenCalled();
    expect(state.archive).toHaveBeenCalledWith("A", false);
  });
});
