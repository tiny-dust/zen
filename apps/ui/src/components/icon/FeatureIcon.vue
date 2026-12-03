<script setup lang="ts">
import { computed } from "vue";

/**
 * 功能区双色图标（区别于 AppIcon 的线条图标）：
 * - 主形状 `body`：填充块（tone 的 18%）+ 同色描边，保证小尺寸下仍有体积感；
 * - 第二色 `ink` / `dots`：同族强调色，只做点缀，不承担「是什么」的信息；
 * - 颜色全部走主题 token（--color-accent / --color-accent-2 / --color-ok / --agent-thinking …），
 *   组件内不写死任何色值；关闭态/悬停态由调用方给 currentColor 或 muted。
 * 语义规则：成功/警告/失败仍用各自形状（对勾/感叹/叉）的线条图标，不靠这里的配色区分。
 */
export type FeatureIconName =
  | "chat"
  | "agent"
  | "tool"
  | "git"
  | "file"
  | "browser"
  | "trace"
  | "service"
  | "terminal"
  | "settings"
  | "project"
  | "workspace"
  | "session"
  | "filter"
  | "add"
  | "copy"
  | "retry"
  | "export";

interface IconSpec {
  /** 主色（语义 token） */
  tone: string;
  /** 第二色（强调 token） */
  alt: string;
  /** 主形状：填充块 + 描边 */
  body?: string;
  /** 主色补充线条 */
  line?: string[];
  /** 第二色线条 */
  ink?: string[];
  /** 第二色实心圆 [cx, cy, r] */
  dots?: Array<[number, number, number]>;
  /** 主色实心圆 [cx, cy, r] */
  pins?: Array<[number, number, number]>;
}

const TONE = {
  accent: "var(--color-accent)",
  accent2: "var(--color-accent-2)",
  blue: "var(--color-blue)",
  link: "var(--color-link)",
  ok: "var(--color-ok)",
  icon: "var(--color-icon)",
  teal: "var(--color-graph-4)",
  purple: "var(--color-graph-3)",
  thinking: "var(--agent-thinking)",
} as const;

const ICONS: Record<FeatureIconName, IconSpec> = {
  // 对话气泡：accent 主体 + accent-2 输入点
  chat: {
    tone: TONE.accent,
    alt: TONE.accent2,
    body: "M4.2 2.6h7.6A1.9 1.9 0 0 1 13.7 4.5v4.6a1.9 1.9 0 0 1-1.9 1.9H7.2l-2.6 2a.55.55 0 0 1-.9-.44V11a1.9 1.9 0 0 1-1.4-1.84V4.5a1.9 1.9 0 0 1 1.9-1.9Z",
    dots: [
      [5.6, 7.5, 0.78],
      [8.3, 7.5, 0.78],
    ],
  },
  // 智能体头部：accent 主体 + indigo 双眼
  agent: {
    tone: TONE.accent,
    alt: TONE.thinking,
    body: "M4.6 5.6h6.8A2.4 2.4 0 0 1 13.8 8v2.3a2.4 2.4 0 0 1-2.4 2.4H4.6a2.4 2.4 0 0 1-2.4-2.4V8a2.4 2.4 0 0 1 2.4-2.4Z",
    line: ["M6.1 10.9h3.8", "M8 2.4v3.2"],
    pins: [[8, 2.4, 1.05]],
    dots: [
      [6.2, 8.1, 0.85],
      [9.8, 8.1, 0.85],
    ],
  },
  // 工具（扳手）：blue 开口头 + accent 手柄
  tool: {
    tone: TONE.blue,
    alt: TONE.accent,
    line: ["M7.3 6.5A3.1 3.1 0 1 1 9.5 8.7"],
    ink: ["M8.1 7.9 3.6 12.4"],
  },
  // 分支：ok 主干 + blue 分支
  git: {
    tone: TONE.ok,
    alt: TONE.blue,
    line: ["M5.2 5.1v5.8", "M5.2 8.7c0-2 1.4-3.7 3.4-3.7h2.6"],
    pins: [
      [5.2, 3.6, 1.5],
      [5.2, 12.4, 1.5],
    ],
    dots: [[11.4, 5, 1.5]],
  },
  // 文档：link 页面 + accent 正文行
  file: {
    tone: TONE.link,
    alt: TONE.accent,
    body: "M4.5 2.5H8.4L13 7.1V12a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 12V4a1.5 1.5 0 0 1 1.5-1.5Z",
    line: ["M8.4 2.7v3.3a1.1 1.1 0 0 0 1.1 1.1H12.9"],
    ink: ["M5.4 9.3h5.2", "M5.4 11.4h3.4"],
  },
  // 浏览器窗口：teal 窗口 + accent 地址行
  browser: {
    tone: TONE.teal,
    alt: TONE.accent,
    body: "M4.4 2.5h7.2A1.9 1.9 0 0 1 13.5 4.4v7.2a1.9 1.9 0 0 1-1.9 1.9H4.4a1.9 1.9 0 0 1-1.9-1.9V4.4a1.9 1.9 0 0 1 1.9-1.9Z",
    line: ["M2.6 6.2h10.8"],
    pins: [
      [4.5, 4.4, 0.62],
      [6.3, 4.4, 0.62],
    ],
    ink: ["M5.4 9.4h5.2"],
  },
  // 运行轨迹：ok/indigo 双色脉冲
  trace: {
    tone: TONE.ok,
    alt: TONE.thinking,
    line: ["M2.5 8.2h2.2l1.9-4.3"],
    ink: ["M6.6 3.9l2.3 8.4 1.9-4.1h2.8"],
    pins: [[13.6, 8.2, 0.8]],
  },
  // 常驻服务：teal 两个进程块 + accent-2 指示灯
  service: {
    tone: TONE.teal,
    alt: TONE.accent2,
    body:
      "M3.1 2.6h9.8a1.6 1.6 0 0 1 1.6 1.6v1.6a1.6 1.6 0 0 1-1.6 1.6H3.1a1.6 1.6 0 0 1-1.6-1.6V4.2a1.6 1.6 0 0 1 1.6-1.6Z" +
      "M3.1 8.6h9.8a1.6 1.6 0 0 1 1.6 1.6v1.6a1.6 1.6 0 0 1-1.6 1.6H3.1a1.6 1.6 0 0 1-1.6-1.6v-1.6a1.6 1.6 0 0 1 1.6-1.6Z",
    line: ["M6.4 5.1h5.4", "M6.4 11.1h5.4"],
    dots: [
      [4.1, 5.1, 0.62],
      [4.1, 11.1, 0.62],
    ],
  },
  // 终端：ok 窗口 + accent 提示符
  terminal: {
    tone: TONE.ok,
    alt: TONE.accent,
    body: "M3.4 3.4h9.2A1.7 1.7 0 0 1 14.3 5.1v6.6a1.7 1.7 0 0 1-1.7 1.7H3.4a1.7 1.7 0 0 1-1.7-1.7V5.1a1.7 1.7 0 0 1 1.7-1.7Z",
    ink: ["M4.9 6.6 6.7 8.4 4.9 10.2"],
    line: ["M8.4 10.2h3"],
  },
  // 设置（滑杆）：中性轨道 + accent 旋钮
  settings: {
    tone: TONE.icon,
    alt: TONE.accent,
    line: ["M2.6 5.4h10.8", "M2.6 10.6h10.8"],
    dots: [
      [5.2, 5.4, 1.55],
      [9.9, 5.4, 1.55],
      [7.4, 10.6, 1.55],
    ],
  },
  // 项目目录：accent 文件夹 + accent-2 内容点
  project: {
    tone: TONE.accent,
    alt: TONE.accent2,
    body: "M2.6 4.4A1.5 1.5 0 0 1 4.1 2.9h2.4c.5 0 1 .22 1.3.6l.6.8h3.5a1.5 1.5 0 0 1 1.5 1.5v5.8a1.5 1.5 0 0 1-1.5 1.5H4.1a1.5 1.5 0 0 1-1.5-1.5V4.4Z",
    dots: [[8, 9.2, 0.95]],
  },
  // 工作区：teal 公文包 + indigo 锁扣
  workspace: {
    tone: TONE.teal,
    alt: TONE.thinking,
    body: "M3.4 5.6h9.2a1.5 1.5 0 0 1 1.5 1.5v5.4a1.5 1.5 0 0 1-1.5 1.5H3.4a1.5 1.5 0 0 1-1.5-1.5V7.1a1.5 1.5 0 0 1 1.5-1.5Z",
    line: ["M6 5.6V4.4a1.5 1.5 0 0 1 1.5-1.5h1a1.5 1.5 0 0 1 1.5 1.5v1.2"],
    dots: [[8, 9.6, 0.95]],
  },
  // 会话：link 卡片 + ok 第二行文本
  session: {
    tone: TONE.link,
    alt: TONE.ok,
    body: "M3.4 3.2h9.2A1.5 1.5 0 0 1 14.1 4.7v6.6a1.5 1.5 0 0 1-1.5 1.5H3.4a1.5 1.5 0 0 1-1.5-1.5V4.7a1.5 1.5 0 0 1 1.5-1.5Z",
    line: ["M5.4 6.6h5.2"],
    ink: ["M5.4 9.3h3.4"],
  },
  // 筛选：中性漏斗 + accent 过滤层
  filter: {
    tone: TONE.icon,
    alt: TONE.accent,
    body: "M2.4 3.6a1 1 0 0 1 1-1h9.2a1 1 0 0 1 .8 1.6L9.6 9v3.6a.9.9 0 0 1-1.4.8l-1.6-1.1a.9.9 0 0 1-.4-.8V9L2.6 4.2a1 1 0 0 1-.2-.6Z",
    ink: ["M5.9 5.5h4.2"],
  },
  // 新建：ok 方块 + accent 加号
  add: {
    tone: TONE.ok,
    alt: TONE.accent,
    body: "M4.6 2.6h6.8A2 2 0 0 1 13.4 4.6v6.8a2 2 0 0 1-2 2H4.6a2 2 0 0 1-2-2V4.6a2 2 0 0 1 2-2Z",
    ink: ["M8 5.2v5.6", "M5.2 8h5.6"],
  },
  // 复制：blue 前页 + ok 后页
  copy: {
    tone: TONE.blue,
    alt: TONE.ok,
    body: "M6 5.5h4.9A1.6 1.6 0 0 1 12.5 7.1v5.3a1.6 1.6 0 0 1-1.6 1.6H6a1.6 1.6 0 0 1-1.6-1.6V7.1A1.6 1.6 0 0 1 6 5.5Z",
    ink: ["M4.4 10.2V4a1.6 1.6 0 0 1 1.6-1.6h4.6"],
  },
  // 重试（重新生成）：accent 弧线 + blue 箭头
  retry: {
    tone: TONE.accent,
    alt: TONE.blue,
    line: ["M2.6 11.6c.5-4.7 3.2-7.2 7.5-7.4h2.7"],
    ink: ["M10.7 1.9 13.2 4.2 10.7 6.5"],
  },
  // 导出：purple 托盘 + accent 下行箭头
  export: {
    tone: TONE.purple,
    alt: TONE.accent,
    line: ["M2.9 9.7v2a1.6 1.6 0 0 0 1.6 1.6h7a1.6 1.6 0 0 0 1.6-1.6v-2"],
    ink: ["M8 2.5v7.2", "M5.5 7.1 8 9.6 10.5 7.1"],
  },
};

/** 未知 name 不崩：退化成中性圆点，调用方可见但不抛错 */
const FALLBACK: IconSpec = {
  tone: TONE.icon,
  alt: TONE.accent,
  body: "M8 2.4a5.6 5.6 0 1 1 0 11.2A5.6 5.6 0 0 1 8 2.4Z",
  dots: [[8, 8, 1.3]],
};

const props = withDefaults(
  defineProps<{
    name: FeatureIconName | string;
    size?: "nav" | "inline" | "empty" | number;
    /** 激活态：填充块更实（选中标签 / 当前区块） */
    active?: boolean;
    /** 弱化态：主色降到次要文字色（禁用或非焦点） */
    muted?: boolean;
    /** 需要朗读时给名字；默认装饰性隐藏 */
    label?: string;
  }>(),
  { size: "inline" },
);

const SIZE_MAP = { nav: 18, inline: 16, empty: 22 } as const;

const px = computed(() => (typeof props.size === "number" ? props.size : SIZE_MAP[props.size]));
const spec = computed<IconSpec>(() => ICONS[props.name as FeatureIconName] ?? FALLBACK);
const paint = computed(() => ({
  "--fi-tone": props.muted ? "var(--color-mut)" : spec.value.tone,
  "--fi-alt": spec.value.alt,
}));
const a11y = computed(() =>
  props.label
    ? { role: "img" as const, "aria-label": props.label }
    : { "aria-hidden": true as const },
);
</script>

<template>
  <svg
    viewBox="0 0 16 16"
    :width="px"
    :height="px"
    fill="none"
    class="feature-icon shrink-0"
    :class="{ 'is-active': active, 'is-muted': muted }"
    :style="paint"
    v-bind="a11y"
  >
    <path v-if="spec.body" :d="spec.body" class="fi-body" />
    <path v-for="d in spec.line" :key="`l-${d}`" :d="d" class="fi-line" />
    <circle
      v-for="[cx, cy, r] in spec.pins"
      :key="`p-${cx}-${cy}`"
      :cx="cx"
      :cy="cy"
      :r="r"
      class="fi-pin"
    />
    <path v-for="d in spec.ink" :key="`i-${d}`" :d="d" class="fi-ink" />
    <circle
      v-for="[cx, cy, r] in spec.dots"
      :key="`d-${cx}-${cy}`"
      :cx="cx"
      :cy="cy"
      :r="r"
      class="fi-dot"
    />
  </svg>
</template>

<style scoped>
/* 填充块浓度：默认 18%，激活提高一档，弱化降一档 */
.feature-icon {
  --fi-block-mix: 18%;
}

.feature-icon.is-active {
  --fi-block-mix: 30%;
}

.feature-icon.is-muted {
  --fi-block-mix: 12%;
}

.feature-icon .fi-body {
  fill: color-mix(in srgb, var(--fi-tone) var(--fi-block-mix), transparent);
  stroke: var(--fi-tone);
  stroke-width: 1.5;
  stroke-linejoin: round;
  stroke-linecap: round;
}

.feature-icon .fi-line {
  stroke: var(--fi-tone);
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.feature-icon .fi-pin {
  fill: var(--fi-tone);
}

.feature-icon .fi-ink {
  stroke: var(--fi-alt);
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.feature-icon .fi-dot {
  fill: var(--fi-alt);
}

/* 减少动态效果偏好：图标本身无动画，这里只兜底任何继承来的动画 */
@media (prefers-reduced-motion: reduce) {
  .feature-icon {
    transition: none;
  }
}
</style>
