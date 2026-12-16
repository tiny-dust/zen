import { ansiToSpans, type AnsiSpan } from "@/components/chat/ansi";

// File logs have no ANSI colours. Match addresses first so URL paths such as /error stay intact.
const tokens = {
  address: /\b(?:https?|wss?):\/\/[^\s<>"']+|(?:\blocalhost|\b(?:\d{1,3}\.){3}\d{1,3}|\[::1?\]):\d{1,5}\b|(?:\bport|端口)[:：= \t]+\d{1,5}\b/,
  error: /\b(?:err(?:_\w+)?|\w*error|\w*exception|fatal|panic|fail(?:ed|ure)?|EADDRINUSE|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|EACCES|EPERM)\b|(?:启动|连接|绑定)?失败|错误|异常/,
  warning: /\b(?:warn(?:ing)?|deprecated|timeout|not[ \t]+(?:ready|listening|successful))\b|警告|超时|未就绪/,
  success: /\b(?:ready|listening|success(?:ful(?:ly)?)?)\b|启动成功|已就绪|正在监听/,
  info: /\b(?:info|debug|trace)\b|调试/,
};
const tones = Object.keys(tokens);
const matcher = new RegExp(Object.entries(tokens).map(([name, re]) => "(?<" + name + ">" + re.source + ")").join("|"), "gi");

export function serviceOutputSpans(text: string): AnsiSpan[] {
  const spans: AnsiSpan[] = [];
  for (const { text: value, cls, style } of ansiToSpans(text)) {
    // Tint the current theme's text rather than drawing e.g. bright yellow on a light surface.
    const tint = style?.replace(/(color|background):/g, "--ansi-$1:");
    let cursor = 0;
    for (const match of value.matchAll(matcher)) {
      if (match.index > cursor) spans.push({ text: value.slice(cursor, match.index), cls, style: tint });
      const name = tones.find(key => match.groups?.[key] !== undefined);
      spans.push({ text: match[0], cls: (cls ? cls + " " : "") + "log-" + name });
      cursor = match.index + match[0].length;
    }
    if (cursor < value.length) spans.push({ text: value.slice(cursor), cls, style: tint });
  }
  return spans;
}
