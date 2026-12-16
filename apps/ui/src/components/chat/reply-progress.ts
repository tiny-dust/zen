import { i18n } from "@/locales";
import type { ReplyStage } from "./message-groups";
import { terminalIntent } from "./terminal-intent";
import { toolDisplay, toolStateLabel, type ToolPart } from "./tool-part";
import { toolResultState } from "./tool-result";

const { t } = i18n.global;

// Only public, short labels. Never fall back to reasoning, shell text, stdout or tool messages.
function publicText(value: unknown) {
  if (typeof value !== "string" || value.length > 96 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return "";
  const text = value.trim().replace(/^\*\*([^*]+)\*\*$/, "$1").trim();
  if (/[\\/`$|;&<>=@]|--|(?:token|password|secret|bearer|api[_-]?key|密钥|口令|密码)|[\w-]{28,}/i.test(text)) return "";
  return text;
}

function actionLabel(tool: ToolPart) {
  const args = tool.args as Record<string, unknown> | undefined;
  if (tool.toolName === "runTerminal") {
    const label = publicText(args?.progressLabel).replace(/^正在/, "").trim();
    if (label && typeof args?.command === "string" && !args.command.includes(label)
      && !/^(?:已|成功|完成|失败|sudo |echo |bash |sh |powershell |cmd |done\b|completed\b)/i.test(label)
      && terminalIntent(label) === "other") return label;
    return t(`progress.terminal.${terminalIntent(args?.command)}`);
  }
  if (tool.toolName === "discuss" && tool.state === "running" && tool.message?.includes("（summarizing）")) {
    return t("progress.summarizing");
  }
  if (tool.toolName.startsWith("cua")) return t("progress.computer");
  if (tool.toolName === "listManagedServiceInstances") return t("progress.services");
  if (tool.toolName === "browserEvaluate") return t("progress.browser");
  const { label, target } = toolDisplay(tool.toolName, tool.args);
  if (!target || (target.kind === "text" && tool.toolName !== "loadSkill")) return label;
  const name = publicText(target.text.split(/[\\/]/).filter(Boolean).at(-1));
  return name && name !== "." && name !== ".." ? `${label} ${name}` : label;
}

function checklist(tool: ToolPart, live = false, previous?: ToolPart) {
  const { tasks, currentTaskId } = (tool.args ?? {}) as { tasks?: unknown; currentTaskId?: unknown };
  if (!Array.isArray(tasks) || !tasks.length || !tasks.every(task => typeof task?.done === "boolean")) return "";
  const pending = tasks.filter(task => !task.done);
  if (live && typeof currentTaskId === "string" && currentTaskId.trim()) {
    const action = publicText(pending.find(task => task.id === currentTaskId)?.label);
    if (action) return t("progress.current", { action });
  }
  if (!live && previous && !(tool.args as { startNew?: boolean }).startNew) {
    const prior = (previous.args as { tasks?: unknown } | undefined)?.tasks;
    if (Array.isArray(prior)) {
      const pendingIds = new Set(prior.filter(item => item?.done === false).map(item => item.id));
      const changed = tasks.filter(item => item.done && typeof item.id === "string" && pendingIds.has(item.id));
      const action = changed.length === 1 && publicText(changed[0].label);
      if (action) return t("progress.completed", { action });
    }
  }
  if (!live && pending.length === tasks.length) return t("progress.planned", { count: tasks.length });
  const count = t("progress.checklist", { done: tasks.length - pending.length, total: tasks.length });
  const task = live && publicText(pending[0]?.label);
  return task ? count + " · " + t("progress.next", { task }) : count;
}

function resultLabel(tool: ToolPart, previous?: ToolPart) {
  const state = toolResultState(tool);
  const action = actionLabel(tool);
  if (state === "ok") {
    if (tool.toolName === "updateTasks") return checklist(tool, false, previous) || t("progress.completed", { action });
    return t("progress.completed", { action });
  }
  const label = t("progress.outcome", { action, state: toolStateLabel(state) });
  const code = (tool.output as { exitCode?: unknown } | undefined)?.exitCode;
  return tool.toolName === "runTerminal" && state === "error" && typeof code === "number" && Number.isInteger(code) && code !== 0
    ? label + " · " + t("progress.exitCode", { code }) : label;
}

/** A failed stage must never look successful just because the last command succeeded. */
export function stageSummary(stage: ReplyStage) {
  const tools = stage.parts.filter((part): part is ToolPart => part.type === "tool");
  const tool = tools.find(item => toolResultState(item) !== "ok") ?? tools.at(-1);
  if (!tool) return { label: t("chat.bubble.thoughts") };
  return { label: resultLabel(tool, stage.previousPlan), icon: toolDisplay(tool.toolName, tool.args).icon };
}

interface RunSignals {
  paused: boolean;
  approving: boolean;
  answering: boolean;
  writing: boolean;
  reasoning?: boolean;
}

/** Scope the digest to one reply. Parallel calls can remain active across later reasoning or tool results. */
export function replyProgress(calls: ToolPart[], signals: RunSignals) {
  let last: ToolPart | undefined;
  let approval = signals.approving;
  let running: ToolPart | undefined;
  let queued: ToolPart | undefined;
  let activeCount = 0;
  for (const tool of calls) {
    if (tool.state === "awaiting-approval") approval = true;
    else if (tool.state === "input-streaming" || tool.state === "running") {
      activeCount++;
      if (tool.state === "running" && !tool.waitingLock) running = tool;
      else queued = tool;
    } else {
      last = tool;
    }
  }

  const current = running ?? queued;
  const state = last && toolResultState(last);
  if (signals.paused) return { headline: t("chat.bubble.paused"), waiting: true };
  if (approval) return { headline: t("progress.approval"), waiting: true };
  if (signals.answering) return { headline: t("progress.answer"), waiting: true };

  let headline: string;
  if (current) {
    const action = actionLabel(current);
    if (current.waitingLock) headline = t(`progress.lock.${current.waitingLock}`) + " · " + action;
    else if (current.state === "input-streaming") headline = t("progress.preparing", { action });
    else {
      headline = t("progress.doing", { action });
      if (Number.isFinite(current.percent)) headline += " · " + toolStateLabel("running", current.percent);
    }
    if (activeCount > 1) headline += " · " + t("progress.parallel", { count: activeCount - 1 });
  } else if (signals.writing) headline = t("progress.writing");
  else if (!last) headline = t(signals.reasoning ? "progress.understanding" : "chat.bubble.thinking");
  else if (state === "error") headline = t("progress.inspect") + " · " + resultLabel(last);
  else if (state !== "ok") headline = resultLabel(last);
  else if (last.toolName === "updateTasks") headline = checklist(last, true) || t("progress.continuing");
  else if (last.toolName === "spawnAgent" || last.toolName === "askUser") headline = t("progress.continuing");
  else headline = t(signals.reasoning ? "progress.analyzing" : "progress.recent", { action: actionLabel(last) });
  return { headline, waiting: !!current?.waitingLock };
}
