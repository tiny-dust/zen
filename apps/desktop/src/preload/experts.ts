import { ipcRenderer } from "electron";

import type { ExpertProfile } from "@zen/shared";

export const expertsApi = {
  experts: {
    list(): Promise<ExpertProfile[]> {
      return ipcRenderer.invoke("experts:list");
    },
    save(experts: ExpertProfile[]): Promise<ExpertProfile[]> {
      return ipcRenderer.invoke("experts:save", experts);
    },
    templates(): Promise<ExpertProfile[]> {
      return ipcRenderer.invoke("experts:templates");
    },
  },
};
