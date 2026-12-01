import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { watchNavigationDownload } from "./navigation-download";

function fixture() {
  const session = new EventEmitter();
  const view = { session } as unknown as Electron.WebContents;
  const target = "https://example.test/download";
  const file = { getURLChain: () => [target, `${target}.apk`] };
  return { session, view, target, file };
}

afterEach(() => vi.useRealTimers());

describe("watchNavigationDownload", () => {
  it("matches the original URL through redirects and only its own WebContents", async () => {
    const { session, view, target, file } = fixture();
    const watcher = watchNavigationDownload(view, `${target}#section`);
    const result = watcher.wait(500);
    session.emit("will-download", null, file, { session });
    session.emit("will-download", null, { getURLChain: () => ["https://example.test/other"] }, view);
    session.emit("will-download", null, file, view);
    await expect(result).resolves.toBe(true);
    watcher.dispose();
    expect(session.listenerCount("will-download")).toBe(0);
  });

  it("does not treat ERR_FAILED without a download as a download", async () => {
    vi.useFakeTimers();
    const { session, view, target } = fixture();
    const watcher = watchNavigationDownload(view, target);
    const result = watcher.wait(500);
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toBe(false);
    watcher.dispose();
    expect(session.listenerCount("will-download")).toBe(0);
  });
});
