// ComposerEditor 的源文本解析：把 markdown 源文本拆成装饰分段（纯函数，不依赖组件实例）。

import { referencesIn, type ComposerReference } from "@/lib/composer-references";
import type { ComposerAttachment } from "@/stores/chat-types";
import type { ComposerElementMark } from "@/lib/browser-element";

export type SegmentKind =
  | "text"
  | "bold"
  | "link"
  | "marker"
  | "token"
  | "skill"
  | "mcp"
  | "url";

export interface Segment {
  kind: SegmentKind;
  text: string;
  attachmentId?: string;
  reference?: ComposerReference;
}

interface MarkedRange {
  start: number;
  end: number;
  segment: Segment;
}

function overlaps(marked: MarkedRange[], start: number, end: number): boolean {
  return marked.some((range) => start < range.end && end > range.start);
}

/** 进行中的文件 / 技能 / MCP 触发 token 范围：范围内的提及不做引用装饰（选中落定后才变 tag） */
export interface MentionExcludeRange {
  start: number;
  end: number;
}

/**
 * 未注册提及是否呈引用形态：字母/下划线开头（排除 "$5.00" 一类数字文本）。
 * 与消息列表 FILE_REF_RE 同规则：目录（$src）、中文路径（$需求.md）、无扩展名文件均命中。
 */
function isReferenceLikeMention(token: string): boolean {
  return /^[\p{L}_]/u.test(token.slice(1));
}

/** 把 source 解析成装饰分段：token（附件引用）> 行首清单标记 > 加粗 > 链接，其余为纯文本。
 * excludeMention：引用弹层打开时的输入中 token（tokenStart..光标），期间保持纯文本，避免「还没选中就变 tag」。 */
export function parseSegments(
  source: string,
  attachments: ComposerAttachment[],
  elements: ComposerElementMark[] | undefined,
  excludeMention?: MentionExcludeRange | null,
): Segment[] {
  const marked: MarkedRange[] = [];
  const inProgress = (start: number, end: number) => excludeMention != null
    && start < excludeMention.end && end > excludeMention.start;

  for (const { start, text, reference } of referencesIn(source)) {
    marked.push({ start, end: start + text.length, segment: { kind: "token", text, reference } });
  }

  // 附件引用 token：`$文件名`（长名优先，避免同名前缀互相吞并）
  const sortedAttachments = [...attachments].sort((a, b) => b.name.length - a.name.length);
  for (const att of sortedAttachments) {
    const needle = `$${att.name}`;
    let from = 0;
    for (;;) {
      const index = source.indexOf(needle, from);
      if (index < 0) {
        break;
      }
      const end = index + needle.length;
      if (!inProgress(index, end) && !overlaps(marked, index, end)) {
        marked.push({
          start: index,
          end,
          segment: { kind: "token", text: needle, attachmentId: att.id },
        });
      }
      from = index + 1;
    }
  }

  // 技能 token：`/skill:名称`（从 / 弹窗选中后内联在正文里）
  const skillRe = /\/skill:[^\s/]+/g;
  for (;;) {
    const match = skillRe.exec(source);
    if (!match || !match[0]) {
      break;
    }
    if (!inProgress(match.index, match.index + match[0].length) && !overlaps(marked, match.index, match.index + match[0].length)) {
      marked.push({
        start: match.index,
        end: match.index + match[0].length,
        segment: { kind: "skill", text: match[0] },
      });
    }
  }

  // MCP 工具引用 token：`#mcp:服务.工具`（从 # 弹窗选中后内联在正文里，Agent 依据该文本感知）
  const mcpRe = /#mcp:[^\s#]+/g;
  for (;;) {
    const match = mcpRe.exec(source);
    if (!match || !match[0]) {
      break;
    }
    if (!inProgress(match.index, match.index + match[0].length) && !overlaps(marked, match.index, match.index + match[0].length)) {
      marked.push({
        start: match.index,
        end: match.index + match[0].length,
        segment: { kind: "mcp", text: match[0] },
      });
    }
  }

  // 浏览器标注元素：`$el:id`（长 token 优先）
  const sortedElements = [...(elements ?? [])].sort((a, b) => b.token.length - a.token.length);
  for (const item of sortedElements) {
    const needle = item.token;
    let from = 0;
    for (;;) {
      const index = source.indexOf(needle, from);
      if (index < 0) {
        break;
      }
      const end = index + needle.length;
      if (!inProgress(index, end) && !overlaps(marked, index, end)) {
        marked.push({
          start: index,
          end,
          segment: { kind: "token", text: needle, attachmentId: item.id },
        });
      }
      from = index + 1;
    }
  }

  // 未注册为附件的 @/$ 路径提及（@ 文件补全插入的 `$路径` 或手输引用）：与消息列表同规则装饰
  const mentionRe = /(?:^|\s)([@$][\p{L}\p{N}_.\/-]+)/gu;
  for (;;) {
    const match = mentionRe.exec(source);
    if (!match || !match[1]) {
      break;
    }
    const start = match.index + match[0].length - match[1].length;
    const end = start + match[1].length;
    // 弹层输入中的 token 不装饰：选中落定（apply 插入完整 `$路径 `）后才变 tag
    if (!inProgress(start, end) && isReferenceLikeMention(match[1]) && !overlaps(marked, start, end)) {
      marked.push({ start, end, segment: { kind: "token", text: match[1] } });
    }
  }

  scanMarkdown(source, marked);
  // 裸 URL 在 markdown 之后扫描：`[文字](url)` 里的地址已被整段占用，不再重复装饰
  scanBareUrls(source, marked);

  marked.sort((a, b) => a.start - b.start);
  const segments: Segment[] = [];
  let cursor = 0;
  for (const range of marked) {
    if (range.start > cursor) {
      segments.push({ kind: "text", text: source.slice(cursor, range.start) });
    }
    segments.push(range.segment);
    cursor = range.end;
  }
  if (cursor < source.length) {
    segments.push({ kind: "text", text: source.slice(cursor) });
  }
  return segments;
}

/** 在源文本上扫描 markdown 装饰（与 token 区间重叠的丢弃） */
function scanMarkdown(source: string, marked: MarkedRange[]): void {
  const mark = (start: number, end: number, segment: Segment) => {
    if (!overlaps(marked, start, end)) {
      marked.push({ start, end, segment });
    }
  };

  // 清单标记：行首的 - / * / 1.（含缩进），只弱化标记符本身
  const markerRe = /^[ \t]*([-*+]|\d+\.)[ \t]/gm;
  for (;;) {
    const match = markerRe.exec(source);
    if (!match || !match[1]) {
      break;
    }
    const markerText = match[1];
    // match[0] = 缩进 + 标记符 + 一个空白；标记符起点从行尾往回推
    const start = match.index + match[0].length - markerText.length - 1;
    mark(start, start + markerText.length, { kind: "marker", text: markerText });
  }

  // 加粗：**文字**
  const boldRe = /\*\*([^*\n]+)\*\*/g;
  for (;;) {
    const match = boldRe.exec(source);
    if (!match) {
      break;
    }
    mark(match.index, match.index + match[0].length, { kind: "bold", text: match[0] });
  }

  // 链接：[文字](url)
  const linkRe = /\[([^\]\n]+)\]\(([^()\s]+)\)/g;
  for (;;) {
    const match = linkRe.exec(source);
    if (!match) {
      break;
    }
    mark(match.index, match.index + match[0].length, { kind: "link", text: match[0] });
  }
}

/* ---------------- 裸 URL（http/https） ---------------- */

/** 候选串：http(s) 后跟非空白、非引号、非全角标点；结尾标点由 trimUrlTail 再剥 */
const BARE_URL_RE = /https?:\/\/[^\s<>"'`，。；：！？、（）【】「」『』《》]+/gi;

/** 句子标点与被 URL 顺手吞进来的右括号：不成对时才从尾部剥掉 */
const TRAILING_URL_PUNCT = /[.,;:!?'"”’》】」』]/;

function countOf(value: string, char: string): number {
  return value.split(char).length - 1;
}

/** 剥掉 URL 尾部的句子标点；`(bar)` 这类成对括号是地址的一部分，保留 */
export function trimUrlTail(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url.at(-1);
    if (!last) {
      return url;
    }
    const unbalanced =
      (last === ")" && countOf(url, ")") > countOf(url, "(")) ||
      (last === "]" && countOf(url, "]") > countOf(url, "["));
    if (!TRAILING_URL_PUNCT.test(last) && !unbalanced) {
      return url;
    }
    url = url.slice(0, -1);
  }
}

/** 合法 http(s) 地址：能被 URL 解析，且协议与主机名都在（`http://` 这类残缺串不算） */
export function isWebUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/** 扫描裸 URL：只为合法 http/https 建分段，尾部标点留作纯文本（字符不变，光标偏移不受影响） */
function scanBareUrls(source: string, marked: MarkedRange[]): void {
  for (const match of source.matchAll(BARE_URL_RE)) {
    const text = trimUrlTail(match[0]);
    if (!text || !isWebUrl(text)) {
      continue;
    }
    const start = match.index ?? 0;
    if (!overlaps(marked, start, start + text.length)) {
      marked.push({ start, end: start + text.length, segment: { kind: "url", text } });
    }
  }
}

/** 把落在 token/skill/mcp 分段内部的偏移吸附到该分段边缘（edge 决定贴起点还是终点） */
export function snapToToken(
  segments: Segment[],
  offset: number,
  edge: "start" | "end" | "nearest",
): number {
  let start = 0;
  for (const segment of segments) {
    const end = start + segment.text.length;
    if (
      (segment.kind === "token" || segment.kind === "skill" || segment.kind === "mcp") &&
      offset > start &&
      offset < end
    ) {
      return edge === "start" || (edge === "nearest" && offset - start <= end - offset) ? start : end;
    }
    start = end;
  }
  return offset;
}
