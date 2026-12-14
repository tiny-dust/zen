import { ipcRenderer } from "electron";

import type {
  AbilityProbe,
  OcrResult,
  TtsSpeakOptions,
  VoiceStartResult,
  VoiceTranscribeResult,
  ComputerUseProbe,
  ComputerUseState,
  CuaActionResult,
} from "@vela/shared";

/** 系统能力四件套：语音输入 / TTS 播报 / OCR / CUA probe（不支持时 UI 隐藏入口） */
export const systemAbilitiesApi = {
  voice: {
    probe(): Promise<AbilityProbe> {
      return ipcRenderer.invoke("voice:probe");
    },
    start(locale?: string): Promise<VoiceStartResult> {
      return ipcRenderer.invoke("voice:start", locale);
    },
    stop(): Promise<VoiceTranscribeResult> {
      return ipcRenderer.invoke("voice:stop");
    },
    /** 录音期间实时中间结果（partial 字幕）；返回取消订阅函数 */
    onPartial(handler: (text: string) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, text: string) => {
        handler(text);
      };
      ipcRenderer.on("voice:partial", listener);
      return () => {
        ipcRenderer.removeListener("voice:partial", listener);
      };
    },
  },
  tts: {
    probe(): Promise<AbilityProbe> {
      return ipcRenderer.invoke("tts:probe");
    },
    speak(text: string, options?: TtsSpeakOptions): Promise<{ ok: boolean; error?: string }> {
      // 参数必须纯对象：此处只透传可克隆的简单值
      return ipcRenderer.invoke("tts:speak", text, options ? { ...options } : undefined);
    },
    stop(): Promise<{ ok: boolean }> {
      return ipcRenderer.invoke("tts:stop");
    },
    /** 播报进程结束（读完 / 打断 / 出错）推送：用于复位「停止」态 */
    onEnded(handler: () => void): () => void {
      const listener = () => handler();
      ipcRenderer.on("tts:ended", listener);
      return () => {
        ipcRenderer.removeListener("tts:ended", listener);
      };
    },
  },
  ocr: {
    probe(): Promise<AbilityProbe> {
      return ipcRenderer.invoke("ocr:probe");
    },
    recognize(imagePath: string): Promise<OcrResult> {
      return ipcRenderer.invoke("ocr:recognize", imagePath);
    },
  },
  cua: {
    probe(): Promise<ComputerUseProbe> {
      return ipcRenderer.invoke("cua:probe");
    },
    state(): Promise<ComputerUseState> { return ipcRenderer.invoke("cua:state"); },
    stop(id?: string): Promise<CuaActionResult> { return ipcRenderer.invoke("cua:stop", id); },
    onChanged(handler: (state: ComputerUseState) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, state: ComputerUseState) => handler(state);
      ipcRenderer.on("cua:changed", listener);
      return () => ipcRenderer.removeListener("cua:changed", listener);
    },
  },
};
