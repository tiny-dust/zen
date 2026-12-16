/**
 * 在线更新运行环境判定（纯函数，便于单测）。
 *
 * 为什么不能只看 app.isPackaged：dev 脚本会把 Electron 可执行文件重命名成
 * 「Vela Dev」，Electron 会把它误判为已打包应用；此时 electron-updater 会去读
 * `<resources>/app-update.yml`，而开发包里没有这个文件，最终抛 ENOENT。
 */

export type UpdaterBlockReason = "dev" | "missing-config";

export interface UpdaterRuntimeInput {
  /** electron-vite dev 注入；存在即开发模式 */
  rendererUrl: string | undefined;
  /** app.getAppPath()：开发时是源码目录，打包后通常是 Resources/app.asar */
  appPath: string;
  /** process.resourcesPath/app-update.yml 是否存在 */
  updateConfigExists: boolean;
}

/**
 * 返回 null 表示可以安全调用 electron-updater；
 * 否则返回拦截原因：dev = 开发环境；missing-config = 打包产物缺少更新配置。
 */
export function updaterBlockReason(input: UpdaterRuntimeInput): UpdaterBlockReason | null {
  if (input.rendererUrl) {
    return "dev";
  }
  const packagedLayout =
    input.appPath.includes("app.asar") || input.updateConfigExists;
  if (!packagedLayout) {
    return "dev";
  }
  if (!input.updateConfigExists) {
    return "missing-config";
  }
  return null;
}
