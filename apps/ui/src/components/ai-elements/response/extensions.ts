import { code, createShikiRuntime } from "@stream-markdown/code";
import { createJavaScriptRegexEngine } from "shiki";
import { ref } from "vue";

import type { BuiltinTheme, BundledLanguage, BundledTheme, CodeToTokensOptions } from "shiki";
import type { ExtensionOverrides } from "vue-stream-markdown";

import { codeLines } from "@/components/ui/code-block/lines";
import { CODE_THEMES, codeThemeOptions } from "@/lib/code-themes";
export { CODE_THEMES, codeThemeOptions, type CodeThemeOption } from "@/lib/code-themes";

/** 当前选中的主题 id（设置页切换后由 settings store 同步） */
export const codeThemeId = ref("github");

export function setCodeThemeId(id: string) {
  if (codeThemeOptions.value.some((theme) => theme.id === id) && id !== codeThemeId.value) {
    codeThemeId.value = id;
  }
}

export function codeThemePair(id: string = codeThemeId.value): [BuiltinTheme, BuiltinTheme] {
  const theme = codeThemeOptions.value.find((item) => item.id === id) ?? CODE_THEMES[0]!;
  return [theme.light, theme.dark];
}

/** 代码块紧凑化：限高内滚 + 行号，头部与间距由 styles.css 收紧 */
export const compactCodeOptions = {
  lineNumbers: true,
  maxHeight: 420,
} as const;

/** Shiki 代码高亮扩展：深浅主题成对配置（渲染器按当前暗色取用），JS 正则引擎免去 wasm 依赖。
 *  defaultColor: false 让 token 同时产出 --shiki-light / --shiki-dark 两套 CSS 变量，
 *  深浅切换由 styles.css 按 .dark 取用——否则浅色侧变量缺失会整体退灰。 */

/**
 * 流式代码块高亮节流：markdown 渲染器对代码块的每次内容更新（流式 token 逐个
 * 到达）都会全量重跑一次 shiki（JS 正则引擎，成本随块大小线性增长），流式一段
 * 长代码块期间 CPU 会被逐 token 的全量重高亮直接烧满（O(n²) 总量）。
 * 对「增长型」更新做尾随合并：
 * - 流已静止（距上次调用超过 quietMs）：立即执行（首帧 / 静态块 / 停顿后收尾不受影响）
 * - 同一代码块连续增长：合并为一次，静止 quietMs 或距上次实际高亮超过
 *   maxWaitMs（长流式期间周期性上色）才重跑；被合并的旧 promise 立即落定，
 *   调用方的版本守卫会丢弃结果，不悬挂 await
 * - 不同代码块（非前缀增长）到达：挂起的高亮立即补跑，静态多块渲染不漏色
 */
/** 与 @stream-markdown/core 的 CodeHighlightInput 对齐（结构化声明，避免依赖其未导出的类型） */
interface CodeLikeHighlightInput {
  code: string;
  isDark: boolean;
  language: string;
}

export function withStreamingHighlight<T extends { highlight: (input: CodeLikeHighlightInput) => Promise<unknown> }>(
  base: T,
  quietMs = 250,
  maxWaitMs = 1000,
): T {
  let lastCallAt = 0;
  let lastRunAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: {
    input: CodeLikeHighlightInput;
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  } | null = null;

  function runPending(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const held = pending;
    pending = null;
    if (!held) {
      return;
    }
    lastRunAt = Date.now();
    base.highlight(held.input).then(held.resolve, held.reject);
  }

  return {
    ...base,
    highlight(input: CodeLikeHighlightInput) {
      if (!codeLines(input.code)) return Promise.resolve(undefined);
      const now = Date.now();
      const prevCallAt = lastCallAt;
      lastCallAt = now;
      if (pending) {
        const grows =
          input.code.length > pending.input.code.length && input.code.startsWith(pending.input.code);
        if (grows) {
          // 同块增长：旧调用立即落定（其版本守卫已过期，结果会被丢弃），新输入承接
          const stale = pending.resolve;
          pending = null;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          stale(undefined);
        } else {
          // 另一个代码块 / 非增长更新：挂起的高亮立即补跑
          runPending();
        }
      }
      // 流已静止（距上一次调用超过 quietMs）：立即高亮（首帧 / 静态块 / 停顿后收尾）
      if (now - prevCallAt >= quietMs) {
        lastRunAt = now;
        return base.highlight(input);
      }
      // 流式进行中：尾随 quietMs 触发；距上次实际高亮超过 maxWaitMs 强制重跑
      return new Promise((resolve, reject) => {
        pending = { input, resolve, reject };
        timer = setTimeout(runPending, Math.min(quietMs, Math.max(0, lastRunAt + maxWaitMs - now)));
      });
    },
  } as T;
}

// 两条渲染路径共享 @stream-markdown/code 的高亮器。运行时会根据当前代码块
// 的语言、别名和主题补齐资源，不为一段短命令预载整套语言语法。
const highlightOptions = {
  theme: () => codeThemePair(),
  engine: () => createJavaScriptRegexEngine({ forgiving: true }),
  codeToTokenOptions: () => ({ defaultColor: false }) as CodeToTokensOptions<BundledLanguage, BundledTheme>,
};

export function codeHighlighter(lang: BundledLanguage, themes: [BuiltinTheme, BuiltinTheme]) {
  return createShikiRuntime({ ...highlightOptions, lang, theme: () => themes }).getHighlighter();
}

export const streamMarkdownExtensions: ExtensionOverrides = {
  code: withStreamingHighlight(code(highlightOptions)),
};
