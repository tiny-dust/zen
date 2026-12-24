import { ipcRenderer } from "electron";

export const skillsApi = {
  plugins: {
    list() {
      return ipcRenderer.invoke("plugins:list");
    },
    setEnabled(id: string, revision: string, enabled: boolean) {
      return ipcRenderer.invoke("plugins:set-enabled", id, revision, enabled);
    },
    install(sourceDir: string) {
      return ipcRenderer.invoke("plugins:install", sourceDir);
    },
    uninstall(id: string, revision: string) {
      return ipcRenderer.invoke("plugins:uninstall", id, revision);
    },
  },
  skills: {
    marketSearch(query: string) {
      return ipcRenderer.invoke("skills:market-search", query);
    },
    marketInstall(hit: import("@vela/shared").SkillMarketHit) {
      return ipcRenderer.invoke("skills:market-install", hit);
    },
    marketCheckUpdates(skills: import("@vela/shared").SkillSummary[]) {
      return ipcRenderer.invoke("skills:market-check-updates", skills);
    },
    marketUpdate(skill: import("@vela/shared").SkillSummary) {
      return ipcRenderer.invoke("skills:market-update", skill);
    },
    uninstall(skill: import("@vela/shared").SkillSummary) {
      return ipcRenderer.invoke("skills:uninstall", skill);
    },
    userRoot(): Promise<string> {
      return ipcRenderer.invoke("skills:user-root");
    },
  },
};
