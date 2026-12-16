import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  on: vi.fn(),
  dialog: vi.fn(async () => ({ response: 0 })),
  save: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: { on: mocks.on },
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showMessageBox: mocks.dialog },
}));
vi.mock("../i18n", () => ({ currentLocale: async () => "zh", mainT: () => "test" }));
vi.mock("./passwords", () => ({
  listStoredPasswords: () => [],
  revealPassword: vi.fn(),
  saveCapturedPassword: mocks.save,
}));

import { installPasswordCapture } from "./password-capture";

describe("保存确认只属于发起登录的工作区和主帧", () => {
  it("拒绝未注册视图、子帧和已切走的标签，去重不会影响另一工作区", async () => {
    const payload = { url: "https://example.test/", username: "test", password: "dummy" };
    const fake = () => ({
      isDestroyed: () => false, getURL: () => payload.url, mainFrame: {},
    }) as unknown as Electron.WebContents;
    const a = fake();
    const b = fake();
    let active = "a";
    installPasswordCapture(a, "a", () => active === "a");
    installPasswordCapture(b, "b", () => active === "b");
    const send = (sender: Electron.WebContents, senderFrame = sender.mainFrame) =>
      mocks.on.mock.calls[0]![1]({ sender, senderFrame }, payload);
    send(fake());
    send(a, b.mainFrame);
    send(b);
    await new Promise((done) => setTimeout(done, 0));
    expect(mocks.dialog).not.toHaveBeenCalled();
    mocks.dialog.mockImplementationOnce(async () => {
      active = "b";
      return { response: 0 };
    });
    send(a);
    await vi.waitFor(() => expect(active).toBe("b"));
    expect(mocks.save).not.toHaveBeenCalled();
    send(b);
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledWith(payload, "b"));
    active = "a";
    send(a);
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledWith(payload, "a"));
    expect(mocks.save).toHaveBeenCalledTimes(2);
  });
});
