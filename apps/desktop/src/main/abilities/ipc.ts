import { ipcMain, shell, type IpcMainInvokeEvent, type WebContents } from "electron";

import { registerFeatureProbe } from "../feature-catalog";
import { getCuaService, shutdownCuaService } from "./cua";
import { getOcrService } from "./ocr";
import { shutdownTtsService, getTtsService } from "./tts";
import { shutdownVoiceService, getVoiceService } from "./voice";

/**
 * 系统能力四件套 IPC：语音（ASR）/ TTS / OCR / CUA 的 probe 与操作入口。
 * - probe 结果由渲染层决定按钮显隐（平台不支持时隐藏，不崩）；
 * - CUA 的 agent 工具不在此注册（agent-runner 经 cuaBridge 注入，见 agent-core），
 *   这里只提供 status probe 供未来 UI 开关使用；
 * - 同步把四件套 probe 接线到功能目录（feature:list 据此亮灯）。
 */
export function registerSystemAbilitiesIpc(mainContents: () => WebContents | undefined): void {
  const voice = getVoiceService();
  const tts = getTtsService();
  const ocr = getOcrService();
  const cua = getCuaService();

  registerFeatureProbe("voice", async () => (await voice.probe()).supported);
  registerFeatureProbe("tts", async () => (await tts.probe()).supported);
  registerFeatureProbe("ocr", async () => (await ocr.probe()).supported);
  registerFeatureProbe("cua", async () => (await cua.status()).supported);

  ipcMain.handle("voice:probe", () => voice.probe());
  // 内置浏览器标签和网页 iframe 不参与听写，系统设置也只允许固定的隐私面板。
  function owner(event: IpcMainInvokeEvent) {
    if (event.sender !== mainContents() || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Voice input requires the main window");
    }
    return event.sender;
  }
  ipcMain.handle("voice:start", (event, locale?: string, workspaceName?: string) =>
    voice.start(owner(event), locale, workspaceName));
  ipcMain.handle("voice:stop", (event) => voice.stop(owner(event)));
  ipcMain.handle("voice:cancel", (event) => voice.cancel(owner(event)));
  ipcMain.handle("voice:settings", async (event, permission: "speech" | "microphone") => {
    owner(event);
    if (process.platform === "darwin") {
      const panel = permission === "speech" ? "Privacy_SpeechRecognition" : "Privacy_Microphone";
      await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?" + panel);
    } else if (process.platform === "win32") {
      await shell.openExternal("ms-settings:privacy-microphone");
    }
  });

  ipcMain.handle("tts:probe", () => tts.probe());
  ipcMain.handle("tts:speak", (event, text: string, options?: { voice?: string; rate?: number }) =>
    tts.speak(text, options, () => {
      // 播报结束/被打断：通知发起窗口复位朗读按钮（进程自然退出不会再有其它信号）
      if (!event.sender.isDestroyed()) {
        event.sender.send("tts:ended");
      }
    }),
  );
  ipcMain.handle("tts:stop", () => tts.stop());

  ipcMain.handle("ocr:probe", () => ocr.probe());
  ipcMain.handle("ocr:recognize", (_event, imagePath: string) => ocr.recognize(imagePath));

  ipcMain.handle("cua:probe", () => cua.probe());
}

/** 应用退出：停掉遗留的录音/播报子进程 */
export function shutdownSystemAbilities(): void {
  shutdownCuaService();
  shutdownVoiceService();
  shutdownTtsService();
}
