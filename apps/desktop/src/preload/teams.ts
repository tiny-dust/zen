import { ipcRenderer } from "electron";

import type { ExpertTeam } from "@vela/shared";

export const teamsApi = {
  teams: {
    list(): Promise<ExpertTeam[]> {
      return ipcRenderer.invoke("teams:list");
    },
    save(teams: ExpertTeam[]): Promise<ExpertTeam[]> {
      return ipcRenderer.invoke("teams:save", teams);
    },
    delete(id: string): Promise<ExpertTeam[]> {
      return ipcRenderer.invoke("teams:delete", id);
    },
  },
};
