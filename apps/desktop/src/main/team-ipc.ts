import { ipcMain } from "electron";

import { deleteTeam, loadTeams, saveTeams } from "./team-store";

/** 专家团队 IPC（设置页读写 ~/.zen/teams.json；校验失败原样抛出给渲染层） */
export function registerTeamIpc(): void {
  ipcMain.handle("teams:list", () => loadTeams());
  ipcMain.handle("teams:save", (_event, input: unknown) => saveTeams(input));
  ipcMain.handle("teams:delete", (_event, id: unknown) => deleteTeam(id));
}
