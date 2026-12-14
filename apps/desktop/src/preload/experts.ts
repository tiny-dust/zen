import { ipcRenderer } from "electron";

import type { ExpertAiOptimizedPrompt, ExpertAiSuggestion, ExpertAiTarget, ExpertProfile } from "@vela/shared";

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
    /** AI 自动配置：为每个专家选模型并改写角色指令（只出建议，不落盘） */
    aiAutoConfig(target: ExpertAiTarget): Promise<ExpertAiSuggestion[]> {
      return ipcRenderer.invoke("experts:ai-auto-config", { target });
    },
    /** 单专家角色指令优化（只出建议，不落盘） */
    aiOptimize(expertId: string, target: ExpertAiTarget): Promise<ExpertAiOptimizedPrompt> {
      return ipcRenderer.invoke("experts:ai-optimize", { expertId, target });
    },
  },
};
