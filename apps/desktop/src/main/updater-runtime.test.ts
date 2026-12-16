import { describe, expect, it } from "vitest";

import { updaterBlockReason } from "./updater-runtime";

describe("updaterBlockReason", () => {
  it("electron-vite dev 注入渲染地址：一律按开发模式拦截", () => {
    expect(
      updaterBlockReason({
        rendererUrl: "http://localhost:5173",
        appPath: "/Applications/Vela.app/Contents/Resources/app.asar",
        updateConfigExists: true,
      }),
    ).toBe("dev");
  });

  it("品牌化 dev 包（app 路径仍是源码目录、没有 app-update.yml）：按开发模式拦截，避免 ENOENT", () => {
    expect(
      updaterBlockReason({
        rendererUrl: undefined,
        appPath: "/Users/reynold/Self/vela/apps/desktop",
        updateConfigExists: false,
      }),
    ).toBe("dev");
  });

  it("打包产物（app.asar + app-update.yml）：放行", () => {
    expect(
      updaterBlockReason({
        rendererUrl: undefined,
        appPath: "/Applications/Vela.app/Contents/Resources/app.asar",
        updateConfigExists: true,
      }),
    ).toBeNull();
  });

  it("未打 asar 的打包产物（resources/app + app-update.yml）：放行", () => {
    expect(
      updaterBlockReason({
        rendererUrl: undefined,
        appPath: "/Applications/Vela.app/Contents/Resources/app",
        updateConfigExists: true,
      }),
    ).toBeNull();
  });

  it("打包布局但缺 app-update.yml：明确报缺少更新配置，不抛 ENOENT", () => {
    expect(
      updaterBlockReason({
        rendererUrl: undefined,
        appPath: "/Applications/Vela.app/Contents/Resources/app.asar",
        updateConfigExists: false,
      }),
    ).toBe("missing-config");
  });
});
