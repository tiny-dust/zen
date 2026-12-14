import { ref } from "vue";

import { i18n } from "@/locales";

import type { AbilityProbe } from "@vela/shared";

/**
 * 系统层能力四件套的渲染层状态（语音输入 / TTS / OCR）。
 * - probe 结果模块级缓存一次：多个组件（Composer 麦克风、消息朗读、附件 OCR）共享；
 * - 平台不支持时 supported=false，对应入口直接隐藏（安全降级，不崩）；
 * - window.vela 缺失（单测 stub）或 IPC 异常一律按「不支持」处理，绝不抛错进组件；
 * - CUA 是 agent 工具域，无渲染层操作入口，此处不探测。
 */

const UNSUPPORTED: AbilityProbe = { supported: false, reason: "能力探测失败" };

interface ProbeState {
  probe: AbilityProbe | null;
  promise: Promise<AbilityProbe> | null;
}

const voiceState: ProbeState = { probe: null, promise: null };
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

/** 语音输入（点击开始 → 再点结束 → 转写文本回填输入框） */
const voicePartialText = ref("");
let voicePartialUnsub: (() => void) | null = null;
/** 点击串行化：开始/停止请求在途时忽略重复点击，避免「已有进行中的录音」类竞态 */
let voiceInFlight = false;

/**
 * 会话切换或组件销毁时取消录音：文本丢弃而不是插入到另一个会话的输入框。
 * 主进程一次只允许一路录音，这里不区分发起者。
 */
export async function cancelVoiceInput(): Promise<void> {
  voicePartialText.value = "";
  try {
    await window.vela?.voice?.stop();
  } catch {
    // 没有进行中的录音时 stop 会报错，忽略
  }
}

/** partial 订阅懒接线：只在首次录音时订阅一次，模块级共享给所有调用方 */
function ensureVoicePartialSubscription(): void {
  if (voicePartialUnsub) {
    return;
  }
  voicePartialUnsub =
    window.vela?.voice?.onPartial?.((text) => {
      voicePartialText.value = text;
    }) ?? null;
}

export function useVoiceInput() {
  const supported = ref(false);
  const recording = ref(false);
  const transcribing = ref(false);

  void ensureProbe(voiceState, () => window.vela?.voice?.probe()).then((probe) => {
    supported.value = probe.supported;
  });

  /** 返回 null=本次点击只切换录音态；出错抛出消息供调用方提示 */
  async function toggle(): Promise<string | null> {
    if (!supported.value || transcribing.value || voiceInFlight) {
      return null;
    }
    voiceInFlight = true;
    try {
      return await runToggle();
    } finally {
      voiceInFlight = false;
    }
  }

  async function runToggle(): Promise<string | null> {
    if (!recording.value) {
      // locale = 当前界面语言：系统默认识别语言与用户口音不匹配时结果为空（macOS）
      const started = await window.vela?.voice?.start(i18n.global.locale.value);
      if (!started?.ok) {
        throw new Error(started?.error ?? "无法开始录音");
      }
      recording.value = true;
      voicePartialText.value = "";
      ensureVoicePartialSubscription();
      return null;
    }
    recording.value = false;
    transcribing.value = true;
    try {
      const result = await window.vela?.voice?.stop();
      if (!result?.ok) {
        throw new Error(result?.error ?? "语音识别失败");
      }
      const text = result.text?.trim() ?? "";
      if (!text) {
        throw new Error("EMPTY");
      }
      return text;
    } finally {
      transcribing.value = false;
      voicePartialText.value = "";
    }
  }

  return { supported, recording, transcribing, partialText: voicePartialText, toggle };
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
