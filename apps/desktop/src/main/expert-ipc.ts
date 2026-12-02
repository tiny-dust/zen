import { ipcMain } from "electron";

import { expertTemplates, loadExperts, saveExperts } from "./expert-store";

/** 专家配置 IPC（设置页读写 ~/.zen/experts.json；保存失败原样抛出给渲染层） */
export function registerExpertIpc(): void {
  ipcMain.handle("experts:list", () => loadExperts());
  ipcMain.handle("experts:save", (_event, input: unknown) => saveExperts(input));
  ipcMain.handle("experts:templates", () => expertTemplates());
}
