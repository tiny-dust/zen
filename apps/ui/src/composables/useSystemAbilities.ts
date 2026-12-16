import { computed, ref } from "vue";

import { i18n } from "@/locales";

import type { AbilityProbe } from "@vela/shared";

/**
 * 系统层能力四件套的渲染层状态（语音输入 / TTS / OCR）。
 * - 朗读和附件 OCR 探测结果共享，语音输入在点击时检查依赖；
 * - 平台不支持时 supported=false，对应入口直接隐藏（安全降级，不崩）；
 * - window.vela 缺失（单测 stub）或 IPC 异常一律按「不支持」处理，绝不抛错进组件；
 * - CUA 是 agent 工具域，无渲染层操作入口，此处不探测。
 */

const UNSUPPORTED: AbilityProbe = { supported: false, reason: "能力探测失败" };

interface ProbeState {
  probe: AbilityProbe | null;
  promise: Promise<AbilityProbe> | null;
}

const ttsState: ProbeState = { probe: null, promise: null };
const ocrState: ProbeState = { probe: null, promise: null };

/** 探测能力（模块级缓存；任何异常按不支持处理，不抛出到组件） */
function ensureProbe(
  state: ProbeState,
  invoke: () => Promise<AbilityProbe> | undefined,
): Promise<AbilityProbe> {
  if (state.probe) {
    return Promise.resolve(state.probe);
  }
  state.promise ??= Promise.resolve()
    .then(() => invoke() ?? UNSUPPORTED)
    .then((probe) => {
      state.probe = probe;
      return probe;
    })
    .catch(() => {
      state.probe = UNSUPPORTED;
      return UNSUPPORTED;
    });
  return state.promise;
}

/** 兼容仍只暴露 stop 的旧版桌面桥。新版本取消不做转写。 */
export async function cancelVoiceInput(): Promise<void> {
  const api = window.vela?.voice;
  try {
    if (api?.cancel) await api.cancel();
    else await api?.stop();
  } catch {
    // 页面关闭时 IPC 可能已断开；主进程在窗口销毁时也会回收录音。
  }
}

const voiceErrors: Record<string, string> = {
  MIC_DENIED: "micDenied",
  SPEECH_DENIED: "speechDenied",
  SWIFT_TOOL: "swiftTool",
  WINDOWS_SPEECH: "windowsSpeech",
  LOCAL_LANGUAGE: "language",
  NO_INPUT: "noInput",
  START_TIMEOUT: "timeout",
  RECOGNITION: "transcribeFailed",
  BUSY: "busy",
  EMPTY: "emptyResult",
  TOOLS_LINUX: "linuxTools",
  TOOLS_WINDOWS: "windowsSpeech",
};

/** 听写只回填当前编辑器。取消会先使旧的异步回调失效，再通知原生进程。 */
export function useVoiceInput(insert: (text: string) => void, workspaceName?: () => string | undefined) {
  const api = window.vela?.voice;
  const supported = typeof api?.start === "function";
  const phase = ref<"idle" | "starting" | "recording" | "transcribing">("idle");
  const partialText = ref("");
  const levels = ref<number[]>([]);
  const elapsed = ref(0);
  const error = ref("");
  const active = computed(() => phase.value !== "idle");
  const duration = computed(() =>
    [Math.floor(elapsed.value / 60), elapsed.value % 60].map((n) => String(n).padStart(2, "0")).join(":"),
  );
  const permission = computed(() => {
    if (error.value === "SPEECH_DENIED") return "speech";
    if (error.value === "MIC_DENIED" || error.value === "WINDOWS_SPEECH") return "microphone";
    return null;
  });
  const message = computed(() => error.value
    ? i18n.global.t("system-abilities.voice." + (voiceErrors[error.value] ?? "transcribeFailed"))
    : "",
  );
  let generation = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const subscriptions: Array<(() => void) | undefined> = [];

  function reset() {
    generation++;
    phase.value = "idle";
    clearInterval(timer);
    partialText.value = "";
    elapsed.value = 0;
    levels.value = [];
    subscriptions.splice(0).forEach((unsubscribe) => unsubscribe?.());
    document.removeEventListener("keydown", onEscape, true);
  }

  function cancel() {
    error.value = "";
    if (!active.value) return;
    reset();
    void cancelVoiceInput();
  }

  function onEscape(event: KeyboardEvent) {
    if (event.isComposing || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  async function start() {
    if (active.value || !api?.start) return;
    const id = ++generation;
    error.value = "";
    phase.value = "starting";
    document.addEventListener("keydown", onEscape, true);
    try {
      const locale = i18n.global.locale.value;
      const name = workspaceName?.();
      const started = await (name ? api.start(locale, name) : api.start(locale));
      if (id !== generation) return;
      if (!started.ok) {
        error.value = started.error ?? "NO_INPUT";
        reset();
        return;
      }
      phase.value = "recording";
      const begin = Date.now();
      timer = setInterval(() => {
        elapsed.value = Math.floor((Date.now() - begin) / 1000);
      }, 500);
      subscriptions.push(api.onPartial?.((text) => {
        if (id === generation) partialText.value = text;
      }));
      subscriptions.push(api.onLevel?.((level) => {
        if (id === generation) levels.value = [...levels.value.slice(-19), level];
      }));
      subscriptions.push(api.onEnded?.(() => {
        if (id === generation) void finish();
      }));
    } catch {
      if (id !== generation) return;
      cancel();
      error.value = "NO_INPUT";
    }
  }

  async function finish() {
    if (phase.value !== "recording" || !api) return;
    const id = generation;
    phase.value = "transcribing";
    clearInterval(timer);
    try {
      const result = await api.stop();
      if (id !== generation) return;
      const text = result.text?.trim();
      if (!result.ok) error.value = result.error ?? "RECOGNITION";
      else if (!text) error.value = "EMPTY";
      else insert(text);
    } catch {
      if (id === generation) {
        error.value = "RECOGNITION";
        void cancelVoiceInput();
      }
    } finally {
      if (id === generation) reset();
    }
  }

  async function openSettings() {
    if (!permission.value) return;
    try {
      await api?.openSettings(permission.value);
    } catch {
      // 系统深链不可用时保留包含手动操作路径的说明。
    }
  }

  return { supported, phase, active, partialText, levels, duration, message, permission,
    start, finish, cancel, openSettings };
}

/** TTS 播报（助手消息「朗读」/「停止」） */
/** 当前正在朗读的消息 id（模块级共享：一条在播时其它消息显示「停止」） */
const speakingId = ref<string | null>(null);
let ttsEndUnsub: (() => void) | null = null;

/** 播报进程结束推送：自然读完也要复位，否则按钮会一直停在「停止」 */
function ensureTtsEndSubscription(): void {
  if (ttsEndUnsub) {
    return;
  }
  ttsEndUnsub = window.vela?.tts?.onEnded?.(() => {
    speakingId.value = null;
  }) ?? null;
}

export function useTts() {
  const supported = ref(false);
  ensureTtsEndSubscription();

  void ensureProbe(ttsState, () => window.vela?.tts?.probe()).then((probe) => {
    supported.value = probe.supported;
  });

  /** 朗读指定消息；再次点击同一消息则停止 */
  async function toggle(messageId: string, text: string): Promise<void> {
    if (!supported.value) {
      return;
    }
    if (speakingId.value === messageId) {
      await window.vela?.tts?.stop();
      speakingId.value = null;
      return;
    }
    if (speakingId.value != null) {
      // 切换朗读目标：先打断旧的
      await window.vela?.tts?.stop();
    }
    const result = await window.vela?.tts?.speak(text);
    if (result?.ok) {
      speakingId.value = messageId;
    } else {
      throw new Error(result?.error ?? "语音播报不可用");
    }
  }

  function stop(): void {
    if (speakingId.value != null) {
      void window.vela?.tts?.stop();
      speakingId.value = null;
    }
  }

  return { supported, speakingId, toggle, stop };
}

/** OCR（图片附件「识别文字」→ 结果回填输入框） */
export function useOcr() {
  const supported = ref(false);
  const recognizing = ref(false);

  void ensureProbe(ocrState, () => window.vela?.ocr?.probe()).then((probe) => {
    supported.value = probe.supported;
  });

  /** 识别图片；返回文本，失败/空结果抛出消息供调用方提示 */
  async function recognize(imagePath: string): Promise<string> {
    recognizing.value = true;
    try {
      const result = await window.vela?.ocr?.recognize(imagePath);
      if (!result?.ok) {
        throw new Error(result?.error ?? "文字识别失败");
      }
      const text = result.text?.trim() ?? "";
      if (!text) {
        throw new Error("EMPTY");
      }
      return text;
    } finally {
      recognizing.value = false;
    }
  }

  return { supported, recognizing, recognize };
}
