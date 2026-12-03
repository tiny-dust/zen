import type { LineState } from "@/components/chat/delegation-state";

/**
 * 委派扇出的连线画布：核心节点到每张卡的一条水平贝塞尔线，运行中沿线流动的光点，
 * 新派发时从核心 outward 一次闪光，全部完成时 inward 回流（按 Antumi `delegation-particles.ts`
 * 的逻辑改写，无第三方依赖）。
 *
 * 降级：`prefers-reduced-motion` 只画一次静态连线；画布离屏（IntersectionObserver）或页面
 * 不可见时暂停并清空粒子；主题切换时丢弃取色缓存重新读取 CSS token。
 */
type Point = { x: number; y: number };
type Path = { from: Point; to: Point; c1: Point; c2: Point };
type Dot = {
  line: number;
  t: number;
  speed: number;
  size: number;
  color: string;
  comet?: boolean;
  fade?: number;
};
type Spark = { x: number; y: number; vx: number; vy: number; life: number; decay: number; size: number; color: string };
type Ring = { x: number; y: number; r: number; life: number; grow: number; color: string };
type Palette = {
  accent: string;
  running: string;
  awaiting: string;
  completed: string;
  failed: string;
  quiet: string;
  track: string;
};

/** 核心与每张卡之间的连线端点，单位是画布 CSS 像素（由组件测量后传入） */
export type FanoutLayout = { caller: Point; ends: Point[] };

/** 只画静态连线的系统偏好 */
export function reducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function at(path: Path, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * path.from.x + 3 * u * u * t * path.c1.x + 3 * u * t * t * path.c2.x + t * t * t * path.to.x,
    y: u * u * u * path.from.y + 3 * u * u * t * path.c1.y + 3 * u * t * t * path.c2.y + t * t * t * path.to.y,
  };
}

// 主题 token 可能是 color-mix()/light-dark()，先用 1×1 画布解析成 rgb 再按透明度输出
function createProbe(): CanvasRenderingContext2D | null {
  try {
    return typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  } catch {
    return null;
  }
}
const probe = createProbe();
const parsed = new Map<string, [number, number, number]>();
function rgb(color: string): [number, number, number] {
  const known = parsed.get(color);
  if (known) {
    return known;
  }
  let value: [number, number, number] = [128, 128, 128];
  if (probe) {
    try {
      probe.clearRect(0, 0, 1, 1);
      probe.fillStyle = color;
      probe.fillRect(0, 0, 1, 1);
      const [r = 128, g = 128, b = 128] = probe.getImageData(0, 0, 1, 1).data;
      value = [r, g, b];
    } catch {
      value = [128, 128, 128];
    }
  }
  parsed.set(color, value);
  return value;
}
function rgba(color: string, alpha: number): string {
  const [r, g, b] = rgb(color);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function isDarkTheme(): boolean {
  return document.documentElement.classList.contains("dark");
}

export class DelegationParticles {
  private readonly context: CanvasRenderingContext2D | null;
  private states: LineState[] = [];
  private dots: Dot[] = [];
  private sparks: Spark[] = [];
  private rings: Ring[] = [];
  private frame = 0;
  private lastEmit = 0;
  private visible = true;
  private colors: Palette | null = null;
  private dark: boolean | null = null;
  private disposed = false;
  private readonly timers: number[] = [];
  private readonly observer: IntersectionObserver | null;
  private readonly themeObserver: MutationObserver | null;
  private readonly onVisibility = () => this.wake();

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly measure: () => FanoutLayout | null,
  ) {
    let context: CanvasRenderingContext2D | null = null;
    try {
      context = canvas.getContext("2d");
    } catch {
      context = null;
    }
    this.context = context;
    this.observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(([entry]) => {
            this.visible = entry?.isIntersecting ?? true;
            this.wake();
          });
    this.observer?.observe(canvas);
    document.addEventListener("visibilitychange", this.onVisibility);
    // 主题/强调色切换后下一帧重新取色
    this.themeObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            this.colors = null;
            this.dark = null;
            this.wake();
          });
    this.themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-accent-color"],
    });
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    for (const timer of this.timers) {
      window.clearTimeout(timer);
    }
    this.timers.length = 0;
    this.observer?.disconnect();
    this.themeObserver?.disconnect();
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.dots = [];
    this.sparks = [];
    this.rings = [];
  }

  /** 新的连线状态；刚完成的成员从卡片方向往核心回送一颗光点 */
  setStates(states: readonly LineState[]): void {
    const before = this.states;
    this.states = [...states];
    if (!reducedMotion()) {
      states.forEach((state, line) => {
        const was = before[line];
        if (was === undefined || was === state) {
          return;
        }
        const end = this.path(line)?.to;
        if (end && state !== "cancelled") {
          this.burst(end, this.tone(state), state === "completed" ? 12 : 8, 1.1);
        }
        if (state === "completed") {
          this.dots.push({ line, t: 1, speed: -0.009, size: 2.6, comet: true, color: this.palette().completed });
        }
      });
    }
    this.wake();
  }

  /** 派发：核心闪一次，再依次向每个成员送出光点 */
  dispatch(lines: readonly number[]): void {
    if (reducedMotion() || lines.length === 0) {
      this.wake();
      return;
    }
    const caller = this.measure()?.caller;
    if (caller) {
      this.burst(caller, this.palette().accent, 14, 1.3);
      this.rings.push({ ...caller, r: 10, life: 1, grow: 0.7, color: this.palette().accent });
    }
    lines.forEach((line, order) => {
      const timer = window.setTimeout(() => {
        if (this.disposed) {
          return;
        }
        this.dots.push({ line, t: 0, speed: 0.008, size: 2.8, comet: true, color: this.palette().accent });
        this.wake();
      }, 380 * order);
      this.timers.push(timer);
    });
    this.wake();
  }

  /** 全部回到核心：核心处扩散两圈 */
  converge(): void {
    const caller = this.measure()?.caller;
    if (reducedMotion() || !caller) {
      this.wake();
      return;
    }
    this.burst(caller, this.palette().completed, 22, 1.4);
    this.rings.push(
      { ...caller, r: 12, life: 1, grow: 0.55, color: this.palette().completed },
      { ...caller, r: 6, life: 1.3, grow: 0.45, color: this.palette().accent },
    );
    this.wake();
  }

  /** 立刻画一帧；有东西在动时继续按帧推进 */
  wake(): void {
    if (this.disposed || this.frame) {
      return;
    }
    this.frame = requestAnimationFrame((now) => this.draw(now));
  }

  /** 主题色从 CSS token 读回（token 写成 light-dark() 时读回未解析值，先落到元素 color 再取） */
  private palette(): Palette {
    if (this.colors) {
      return this.colors;
    }
    const read = (name: string, fallback: string) => {
      this.canvas.style.color = `var(${name}, ${fallback})`;
      return getComputedStyle(this.canvas).color || fallback;
    };
    this.colors = {
      accent: read("--color-accent", "#ff6a2b"),
      running: read("--color-accent", "#ff6a2b"),
      awaiting: read("--color-accent-2", "#ffb02e"),
      completed: read("--color-ok", "#1a7f37"),
      failed: read("--color-err", "#d23f3f"),
      quiet: read("--color-dim", "#8a8a8a"),
      track: read("--color-line", "#e5e5e5"),
    };
    this.canvas.style.color = "";
    return this.colors;
  }

  private tone(state: LineState): string {
    const palette = this.palette();
    if (state === "queued") {
      return palette.accent;
    }
    if (state === "cancelled") {
      return palette.quiet;
    }
    return palette[state === "awaiting" ? "awaiting" : state === "completed" ? "completed" : state === "failed" ? "failed" : "running"];
  }

  private path(line: number, layout = this.measure()): Path | null {
    const end = layout?.ends[line];
    if (!layout || !end) {
      return null;
    }
    const dx = end.x - layout.caller.x;
    return {
      from: layout.caller,
      to: end,
      c1: { x: layout.caller.x + dx * 0.5, y: layout.caller.y },
      c2: { x: end.x - dx * 0.5, y: end.y },
    };
  }

  private burst(point: Point, color: string, count: number, speed: number): void {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const velocity = speed * (0.4 + Math.random());
      this.sparks.push({
        ...point,
        vx: Math.cos(angle) * velocity,
        vy: Math.sin(angle) * velocity,
        life: 1,
        decay: 0.012 + Math.random() * 0.012,
        size: 0.7 + Math.random() * 1.1,
        color,
      });
    }
  }

  private glow(context: CanvasRenderingContext2D, point: Point, size: number, color: string, alpha: number): void {
    const gradient = context.createRadialGradient(point.x, point.y, 0, point.x, point.y, size * 3);
    gradient.addColorStop(0, rgba(color, 0.9));
    gradient.addColorStop(0.35, rgba(color, 0.35));
    gradient.addColorStop(1, rgba(color, 0));
    context.globalAlpha = alpha * 0.55;
    context.fillStyle = gradient;
    context.beginPath();
    context.arc(point.x, point.y, size * 3, 0, Math.PI * 2);
    context.fill();
    context.globalAlpha = alpha;
    context.fillStyle = "#fff";
    context.beginPath();
    context.arc(point.x, point.y, size * 0.55, 0, Math.PI * 2);
    context.fill();
    context.globalAlpha = alpha * 0.9;
    context.fillStyle = color;
    context.beginPath();
    context.arc(point.x, point.y, size * 0.9, 0, Math.PI * 2);
    context.fill();
  }

  /** 运行/等待中的线路上持续漏出细小光点，等待时更慢更稀 */
  private emit(now: number): void {
    if (now - this.lastEmit < 160) {
      return;
    }
    this.lastEmit = now;
    const palette = this.palette();
    this.states.forEach((state, line) => {
      if (state === "running" && Math.random() < 0.45) {
        this.dots.push({ line, t: 0, speed: 0.0028 + Math.random() * 0.0022, size: 0.8 + Math.random() * 0.9, color: palette.running });
      }
      if (state === "awaiting" && Math.random() < 0.1) {
        this.dots.push({ line, t: 0, speed: 0.0016 + Math.random() * 0.001, size: 0.9 + Math.random() * 0.8, color: palette.awaiting });
      }
    });
  }

  private draw(now: number): void {
    this.frame = 0;
    const context = this.context;
    const layout = this.measure();
    if (!context || !layout) {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (this.canvas.width !== Math.round(width * dpr) || this.canvas.height !== Math.round(height * dpr)) {
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);
    context.globalCompositeOperation = "source-over";
    const palette = this.palette();
    this.states.forEach((state, line) => {
      const path = this.path(line, layout);
      if (!path) {
        return;
      }
      const dashed = state === "queued" || state === "cancelled" || state === "failed";
      context.beginPath();
      context.moveTo(path.from.x, path.from.y);
      context.bezierCurveTo(path.c1.x, path.c1.y, path.c2.x, path.c2.y, path.to.x, path.to.y);
      context.strokeStyle = state === "queued" ? palette.track : this.tone(state);
      context.globalAlpha = state === "queued" ? 1 : state === "cancelled" ? 0.35 : 0.3;
      context.lineWidth = dashed ? 1 : 1.6;
      context.setLineDash(dashed ? [3, 4] : []);
      context.stroke();
      context.setLineDash([]);
    });
    context.globalAlpha = 1;
    // 减少动态或画布不可见：连线按当前状态静止，不再生成粒子
    if (reducedMotion() || !this.visible || document.hidden) {
      this.dots = [];
      this.sparks = [];
      this.rings = [];
      return;
    }

    this.emit(now);
    this.dark ??= isDarkTheme();
    context.globalCompositeOperation = this.dark ? "lighter" : "source-over";
    this.dots = this.dots.filter((dot) => {
      const state = this.states[dot.line];
      if (!dot.comet && state !== "running" && state !== "awaiting") {
        dot.fade = (dot.fade ?? 1) - 0.06;
      }
      if (dot.fade !== undefined && dot.fade <= 0) {
        return false;
      }
      const path = this.path(dot.line, layout);
      if (!path) {
        return false;
      }
      dot.t += dot.speed;
      if (dot.t >= 1 || dot.t <= 0) {
        if (dot.speed < 0) {
          this.burst(path.from, dot.color, 6, 0.9);
        }
        return false;
      }
      if (dot.comet) {
        for (let k = 1; k <= 10; k++) {
          this.glow(context, at(path, Math.max(0, Math.min(1, dot.t - dot.speed * k * 1.4))), dot.size * (1 - k / 12), dot.color, 0.4 * (1 - k / 10));
        }
      }
      this.glow(context, at(path, dot.t), dot.size, dot.color, dot.fade ?? 1);
      return true;
    });
    this.sparks = this.sparks.filter((spark) => {
      spark.x += spark.vx;
      spark.y += spark.vy;
      spark.vx *= 0.95;
      spark.vy *= 0.95;
      spark.life -= spark.decay;
      if (spark.life <= 0) {
        return false;
      }
      this.glow(context, spark, spark.size, spark.color, spark.life);
      return true;
    });
    this.rings = this.rings.filter((ring) => {
      ring.r += ring.grow;
      ring.life -= 0.016;
      if (ring.life <= 0) {
        return false;
      }
      context.globalAlpha = Math.min(1, ring.life) * 0.7;
      context.strokeStyle = ring.color;
      context.lineWidth = 1.5;
      context.beginPath();
      context.arc(ring.x, ring.y, ring.r, 0, Math.PI * 2);
      context.stroke();
      return true;
    });
    context.globalAlpha = 1;
    context.globalCompositeOperation = "source-over";
    const moving =
      this.dots.length > 0 ||
      this.sparks.length > 0 ||
      this.rings.length > 0 ||
      this.states.some((state) => state === "running" || state === "awaiting");
    if (moving) {
      this.frame = requestAnimationFrame((next) => this.draw(next));
    }
  }
}
