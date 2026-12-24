<script setup lang="ts">
import type { ITheme, Terminal } from "@xterm/xterm";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { useAppTheme } from "@/composables/useAppTheme";
import ServiceOutput from "./ServiceOutput.vue";

const props = defineProps<{ label: string; text: string }>();
const emit = defineEmits<{ input: [data: string]; resize: [cols: number, rows: number] }>();
const { t } = useI18n();
const { activePreset, activeCustom, themeStyle, accentColor } = useAppTheme();
const host = ref<HTMLDivElement>();
const unavailable = ref(false);
const invalidPaste = ref(false);
let term: Terminal | undefined;
let observer: ResizeObserver | undefined;
let theme: (() => ITheme) | undefined;

function write(data: string) {
  if (!data || data.length > 4096 || data.includes("\0")) return;
  invalidPaste.value = false;
  emit("input", data);
}

function paste(event: ClipboardEvent) {
  const text = event.clipboardData?.getData("text/plain");
  if (!term || !text) return;
  // 粘贴不会替用户确认一个选项或执行下一条命令。
  if (text.length > 4096 || /[\x00-\x1f\x7f\x85\u2028\u2029]/u.test(text)) {
    invalidPaste.value = true;
    return;
  }
  write(text);
}

function dispose() {
  observer?.disconnect();
  term?.dispose();
  term = undefined;
}

onMounted(async () => {
  try {
    const [{ Terminal }, { FitAddon }, { terminalTheme }] = await Promise.all([
      import("@xterm/xterm"), import("@xterm/addon-fit"), import("@/composables/useTerminalPanes"),
    ]);
    if (!host.value) return;
    theme = terminalTheme;
    const style = getComputedStyle(host.value);
    const terminal = new Terminal({
      theme: theme(), fontFamily: style.fontFamily, fontSize: parseFloat(style.fontSize) || 12,
      lineHeight: 1.5, cursorBlink: false, convertEol: true, scrollback: 1000, logLevel: "off",
    });
    term = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host.value);
    terminal.textarea?.setAttribute("aria-label", props.label);
    terminal.attachCustomKeyEventHandler(event => event.key !== "Tab");
    // xterm 的 onData 也包含回放时的终端属性、光标位置和焦点应答。转义键只采信
    // 键盘事件，其余输入交给 onData，保留中文输入法合成结果且不重复发送。
    terminal.onKey(({ key }) => { if (key.startsWith("\x1b")) write(key); });
    terminal.onData(data => { if (!data.startsWith("\x1b")) write(data); });

    let fitted = false;
    function resize() {
      if (!host.value?.clientWidth || !host.value.clientHeight) return;
      const size = fit.proposeDimensions();
      if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return;
      const cols = Math.min(500, Math.max(10, size.cols));
      const rows = Math.min(200, Math.max(2, size.rows));
      if (fitted && cols === terminal.cols && rows === terminal.rows) return;
      fitted = true;
      terminal.resize(cols, rows);
      emit("resize", cols, rows);
    }
    observer = new ResizeObserver(resize);
    observer.observe(host.value);
    resize();
    if (props.text) terminal.write(props.text);
  } catch {
    dispose();
    unavailable.value = true;
  }
});
onBeforeUnmount(dispose);

watch([activePreset, activeCustom, themeStyle, accentColor], () => {
  if (term && theme) term.options.theme = theme();
}, { flush: "post" });
watch(() => props.label, label => term?.textarea?.setAttribute("aria-label", label));
watch(() => props.text, (text, previous) => {
  // 日志达到上限会改写快照中段。把 RIS 排进同一写队列，避免旧的异步写入覆盖新画面。
  term?.write(text.startsWith(previous) ? text.slice(previous.length) : "\x1bc" + text);
});
</script>

<template>
  <template v-if="unavailable">
    <p role="alert" class="text-xs text-[var(--color-err)]">{{ t("workspaceManagement.terminalFailed") }}</p>
    <ServiceOutput :label="label" :text="text" />
  </template>
  <div v-else class="service-terminal" role="region" :aria-label="label"
    @click="term?.focus()" @keydown.stop @paste.capture.stop.prevent="paste">
    <div ref="host" class="terminal-host" />
    <p v-if="invalidPaste" role="status">{{ t("workspaceManagement.terminalPasteHint") }}</p>
  </div>
</template>

<style scoped>
.service-terminal {
  min-width: 0;
  padding: 8px;
  border-radius: var(--radius-sm);
  color: var(--term-fg);
  background: var(--term-bg);
  font: var(--font-size-xs)/1.5 var(--font-mono);
}
.service-terminal:focus-within { outline: 1px solid var(--ring); }
.terminal-host { height: clamp(144px, 32vh, 300px); overflow: hidden; }
.service-terminal p { margin: 4px 0 0; color: var(--agent-approval); }
</style>
