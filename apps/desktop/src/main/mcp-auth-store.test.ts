import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ root: "", refresh: vi.fn() }));
vi.mock("./zen-dir", () => ({ zenRoot: () => state.root }));
vi.mock("./secret", () => ({ encryptSecret: async (value: string) => `fixture:${value}`, decryptSecret: async (value: string) => value.slice("fixture:".length) }));
vi.mock("@vela/mcp-client", () => ({ refreshAccessToken: state.refresh }));
import { clearMcpAuthEntry, getValidAccessToken, readMcpAuthEntry, saveMcpAuthEntry } from "./mcp-auth-store";

beforeEach(async () => { state.root = await mkdtemp(join(tmpdir(), "mcp-auth-regression-")); state.refresh.mockReset(); });
afterEach(async () => { await rm(state.root, { recursive: true, force: true }); });
const registration = { clientId: "fixture", tokenEndpoint: "https://fixture.invalid/token" };

describe("MCP OAuth refresh persistence", () => {
  it("shares rotating refresh across concurrent callers and keeps the refresh token when omitted", async () => {
    await saveMcpAuthEntry("docs", { accessToken: "expired", refreshToken: "refresh-original", expiresAt: 1 }, registration);
    state.refresh.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return { accessToken: "new-access", expiresAt: Date.now() + 3600000 };
    });
    expect(await Promise.all([getValidAccessToken("docs"), getValidAccessToken("docs"), getValidAccessToken("docs")])).toEqual(["new-access", "new-access", "new-access"]);
    expect(state.refresh).toHaveBeenCalledTimes(1);
    expect((await readMcpAuthEntry("docs"))?.tokens.refreshToken).toBe("refresh-original");
  });
  it("preserves simultaneous authorizations for different servers", async () => {
    await Promise.all([saveMcpAuthEntry("one", { accessToken: "one" }, registration), saveMcpAuthEntry("two", { accessToken: "two" }, registration)]);
    expect((await readMcpAuthEntry("one"))?.tokens.accessToken).toBe("one");
    expect((await readMcpAuthEntry("two"))?.tokens.accessToken).toBe("two");
  });
  it("can renew a revoked token before its nominal expiry without discarding its scope", async () => {
    await saveMcpAuthEntry("docs", { accessToken: "revoked", refreshToken: "refresh", expiresAt: Date.now() + 3600000, scope: "docs:read" }, registration);
    state.refresh.mockResolvedValue({ accessToken: "renewed", expiresAt: Date.now() + 3600000 });
    expect(await getValidAccessToken("docs", { forceRefresh: true })).toBe("renewed");
    expect(state.refresh).toHaveBeenCalledTimes(1);
    expect((await readMcpAuthEntry("docs"))?.tokens.scope).toBe("docs:read");
  });
  it("does not resurrect credentials removed while a token refresh is pending", async () => {
    await saveMcpAuthEntry("docs", { accessToken: "expired", refreshToken: "refresh", expiresAt: 1 }, registration);
    let finish: (value: { accessToken: string }) => void = () => undefined;
    state.refresh.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = getValidAccessToken("docs");
    await vi.waitFor(() => expect(state.refresh).toHaveBeenCalledOnce());
    await clearMcpAuthEntry("docs");
    finish({ accessToken: "late-access" });
    expect(await pending).toBeNull();
    expect(await readMcpAuthEntry("docs")).toBeNull();
  });
});
