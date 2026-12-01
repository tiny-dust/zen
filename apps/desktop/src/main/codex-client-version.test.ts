import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CODEX_CLIENT_VERSION, resolveCodexClientVersion } from "./codex-client-version";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
vi.mock("node:os", () => ({ homedir: vi.fn() }));

beforeEach(() => {
  vi.stubEnv("CODEX_HOME", "");
  vi.mocked(homedir).mockReturnValue(join("home", "test-user"));
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("Codex model catalog client version", () => {
  it("uses the compatibility baseline without an installed CLI or readable cache", async () => {
    vi.mocked(readFile).mockRejectedValue(new Error("ENOENT"));
    expect(CODEX_CLIENT_VERSION).toBe("0.171.0");
    expect(await resolveCodexClientVersion()).toBe(CODEX_CLIENT_VERSION);
    expect(readFile).toHaveBeenCalledWith(join(homedir(), ".codex", "models_cache.json"), "utf8");
  });

  it.each(["0.146.0", "0.160.0", "0.170.99", "0.171.0", "0.99.0"])("does not downgrade for cached version %s", async (version) => {
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ client_version: version }));
    expect(await resolveCodexClientVersion()).toBe(CODEX_CLIENT_VERSION);
  });

  it.each(["0.171.1", "0.172.0", "0.1000.0", "1.0.0"])("adopts newer stable cached version %s using numeric comparison", async (version) => {
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ client_version: version }));
    expect(await resolveCodexClientVersion()).toBe(version);
  });

  it.each([
    undefined, null, 172, "", "0.172", "v0.172.0", "0.172.0-beta.1", "0.172.0+build",
    "0.0172.0", "0.172.0\n", " 0.172.0", "0.172.0\r\nX-Header: value", "0.172.0?extra=1",
    "0.9007199254740992.0", "0.123456789012345678901234567890123.0", true, { version: "0.172.0" },
  ])("ignores invalid or non-stable cached version %j", async (version) => {
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ client_version: version }));
    expect(await resolveCodexClientVersion()).toBe(CODEX_CLIENT_VERSION);
  });

  it.each(["{", "null", "[]", "{}", '"0.172.0"'])("falls back for malformed cache %s", async (text) => {
    vi.mocked(readFile).mockResolvedValue(text);
    expect(await resolveCodexClientVersion()).toBe(CODEX_CLIENT_VERSION);
  });

  it("honors CODEX_HOME without reading credentials or using cached model entries", async () => {
    const root = join("custom", "codex-home");
    vi.stubEnv("CODEX_HOME", root);
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({
      client_version: "0.172.0", models: [{ slug: "cache-only-model" }],
    }));
    expect(await resolveCodexClientVersion()).toBe("0.172.0");
    expect(readFile).toHaveBeenCalledExactlyOnceWith(join(root, "models_cache.json"), "utf8");
  });

  it("rereads the version on each refresh so a newer CLI cache takes effect without restarting", async () => {
    vi.mocked(readFile)
      .mockResolvedValueOnce(JSON.stringify({ client_version: "0.171.0" }))
      .mockResolvedValueOnce(JSON.stringify({ client_version: "0.173.0" }));
    expect(await resolveCodexClientVersion()).toBe("0.171.0");
    expect(await resolveCodexClientVersion()).toBe("0.173.0");
  });
});
