const descriptions = {
  V: "Vela 常规，简单任务首选",
  T: "Vela 团队，仅跨领域且可独立并行时用，额外耗费 token",
  O: "OpenAI Agents 只读审查",
  D: "Deep Agents 分步调研",
  S: "本地 DeepSeek Super-agent 工单",
};

export type PlanChoice = keyof typeof descriptions;

/** 复用 Plan 正文作决策，只列本轮允许的选项。 */
export function planRouteInstruction(choices: readonly PlanChoice[]): string {
  if (!choices.length) return "";
  const menu = choices.map(key => `[[${key}]] ${descriptions[key]}`).join("，");
  return `完整计划后另起最后一行，按任务只写一个执行标记，不解释选择。可选 ${menu}。`;
}

// 最多保留末行的 5 字符候选及其前后换行。若 CRLF 跨块，单独的 CR 也要暂存。
const POSSIBLE_END = /(?:^|\r?\n)(?:\[[^\r\n]{0,4}(?:\r?\n)?)?\r?$|\r$/;
const FINAL_MARKER = /^(?:\r?\n)?\[\[([VTODS])\]\](?:\r?\n)?$/;
const EARLIER_MARKER = /(?:^|\n)\[\[[A-Z]\]\](?=\r?\n|$)/;

/** 严格解析失败后也不能把重复、未知或带空格的路由码本身当成可执行的计划。 */
export function hasPlanBody(text: string): boolean {
  return /\S/.test(text.replace(/\[\[[ \t]*[a-z][ \t]*\]\]/gi, ""));
}

/** 在 delta 同时送往消息、落库和计划交接之前解析，保留正文中的字面量。 */
export class PlanRouteStream {
  private tail = "";
  private atStart = true;
  private hasBody = false;
  private ambiguous = false;

  push(chunk: string): string {
    // 分块不代表换行。行中间补一个仅供正则识别的前缀，避免把内联标记当成独立行。
    const prefix = this.atStart ? "" : ".";
    const input = prefix + this.tail + chunk;
    const end = POSSIBLE_END.exec(input)?.index ?? input.length;
    const visible = input.slice(0, end);
    this.tail = input.slice(end);
    this.ambiguous ||= EARLIER_MARKER.test(visible);
    const text = visible.slice(prefix.length);
    if (text) this.atStart = false;
    this.hasBody ||= /\S/.test(text);
    return text;
  }

  /** 工具切换时转发尚未完成的文字，不能跨工具拼接决策。 */
  flush(): string {
    const text = this.tail;
    this.ambiguous ||= EARLIER_MARKER.test(text);
    this.hasBody ||= /\S/.test(text);
    this.tail = "";
    this.atStart = true;
    return text;
  }

  /** 仅在整段计划收尾时调用，text 是最后需补发的正文。 */
  finish(): { text: string; choice?: PlanChoice } {
    const match = FINAL_MARKER.exec(this.tail);
    if (!match) return { text: this.flush() };
    this.tail = "";
    return this.hasBody && !this.ambiguous
      ? { text: "", choice: match[1] as PlanChoice }
      : { text: "" };
  }
}
