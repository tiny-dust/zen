import type { WorkDocSource, WorkItem } from "@vela/shared";

import type { FeishuDoc } from "../lark/read";
import { sanitizeUntrustedBlock } from "./extract";
import { normalizeProjectKey } from "./memory";
import { errorCodeOf } from "./sources";

/**
 * 推进前的材料准备（只读）：
 * 1. 任务自身的来源摘录（已有，chat / minutes）；
 * 2. 任务来源里明确关联的文档（kind = link，带 url）；
 * 3. 设置里配置的文档来源，按任务标题 / 项目名 / 记忆别名命中才带入；
 * 4. 对话证据只用任务已收集的来源，不为了「找齐材料」遍历聊天。
 *
 * 预算：单任务最多 2 篇文档、每篇 ≤ 2000 字符；对话证据最多 5 条。
 * 每段材料都带出处标签；文档读不到时记「缺文档 / 无权限」，不静默省略。
 */

export const ADVANCE_DOC_MAX_COUNT = 2;
export const ADVANCE_DOC_MAX_CHARS = 2000;
export const ADVANCE_EVIDENCE_MAX_COUNT = 5;
export const ADVANCE_DOC_LABEL_MAX_CHARS = 120;

export interface AdvanceDocMaterial {
  /** 出处：文档标题 */
  label: string;
  url: string;
  content: string;
}

export interface AdvanceMaterialGap {
  label: string;
  url: string;
  /** 人可读的缺口原因：缺文档 / 无权限（附原因码） */
  reason: string;
}

export interface AdvanceEvidence {
  /** 出处：群名 / 私聊对方 / 会议纪要标题 */
  label: string;
  excerpt: string;
}

export interface AdvanceMaterials {
  docs: AdvanceDocMaterial[];
  evidence: AdvanceEvidence[];
  gaps: AdvanceMaterialGap[];
}

/** 关键词最短长度：中文 4 字窗口足够具体，英文单词 3 个字母起 */
const MIN_MATCH_TOKEN = 4;
const MIN_WORD_TOKEN = 3;

/**
 * 把文本切成用于匹配的键：归一化（小写、去标点空白）后取滑窗 4 字片段。
 * 不用整句匹配：标题与文档名往往只有部分重合（「补齐登录模块的单测」 vs 「登录模块需求文档」）。
 */
function matchKeysOf(text: string): string[] {
  const key = normalizeProjectKey(text);
  if (!key) {
    return [];
  }
  const keys = new Set<string>();
  if (key.length >= MIN_WORD_TOKEN && /^[a-z0-9]+$/.test(key)) {
    keys.add(key);
  }
  for (let i = 0; i + MIN_MATCH_TOKEN <= key.length; i += 1) {
    keys.add(key.slice(i, i + MIN_MATCH_TOKEN));
  }
  return [...keys];
}

/**
 * 选出与任务相关的配置文档：停用的不读；命中项目名 / 记忆别名 / 标题关键词才带入。
 * 顺序保持配置顺序，最多 2 篇。
 */
export function selectRelevantDocSources(input: {
  item: Pick<WorkItem, "title" | "projectHint">;
  docSources: WorkDocSource[];
  memoryNames?: string[];
}): WorkDocSource[] {
  const keys = new Set<string>();
  for (const text of [
    input.item.projectHint ?? "",
    ...(input.memoryNames ?? []),
    input.item.title,
  ]) {
    for (const key of matchKeysOf(text)) {
      keys.add(key);
    }
  }
  const hits: WorkDocSource[] = [];
  for (const source of input.docSources) {
    if (!source.enabled) {
      continue;
    }
    const labelKey = normalizeProjectKey(source.label);
    if (!labelKey) {
      continue;
    }
    const matched =
      keys.has(labelKey) || [...keys].some((key) => labelKey.includes(key));
    if (!matched) {
      continue;
    }
    hits.push(source);
    if (hits.length >= ADVANCE_DOC_MAX_COUNT) {
      break;
    }
  }
  return hits;
}

/** 文档读取失败 → 人可读原因；权限类说「无权限」，其余说「缺文档」 */
function gapReasonOf(code: string): string {
  if (code.startsWith("lark_permission_denied")) {
    return `无权限（${code}）`;
  }
  if (code.startsWith("lark_not_logged_in")) {
    return `无权限（未登录：${code}）`;
  }
  return `缺文档（${code}）`;
}

/**
 * 组装一条任务的推进材料。读取失败不影响推进，只记进 gaps，由提示词与返回结果如实说明。
 */
export async function collectAdvanceMaterials(input: {
  item: WorkItem;
  docSources: WorkDocSource[];
  memoryNames?: string[];
  readDoc: (url: string) => Promise<FeishuDoc>;
}): Promise<AdvanceMaterials> {
  const evidence: AdvanceEvidence[] = [];
  for (const source of input.item.sources) {
    if (source.kind === "link") {
      continue;
    }
    if (evidence.length >= ADVANCE_EVIDENCE_MAX_COUNT) {
      break;
    }
    const excerpt = source.excerpt.trim();
    if (!excerpt) {
      continue;
    }
    const author = source.authorName ? `·${source.authorName}` : "";
    evidence.push({ label: `${source.sourceName}${author}`, excerpt });
  }

  // 候选文档：任务自身关联的优先，其次配置里命中的；合计最多 2 篇
  const candidates: Array<{ label: string; url: string }> = [];
  const seenUrl = new Set<string>();
  const push = (label: string, url: string): void => {
    if (candidates.length >= ADVANCE_DOC_MAX_COUNT) {
      return;
    }
    if (!url || seenUrl.has(url)) {
      return;
    }
    seenUrl.add(url);
    candidates.push({ label, url });
  };
  for (const source of input.item.sources) {
    if (source.kind !== "link" || !source.url) {
      continue;
    }
    push(source.sourceName.replace(/^文档·/, ""), source.url);
  }
  if (candidates.length < ADVANCE_DOC_MAX_COUNT) {
    for (const source of selectRelevantDocSources({
      item: input.item,
      docSources: input.docSources,
      ...(input.memoryNames ? { memoryNames: input.memoryNames } : {}),
    })) {
      push(source.label, source.url);
    }
  }

  const docs: AdvanceDocMaterial[] = [];
  const gaps: AdvanceMaterialGap[] = [];
  for (const candidate of candidates) {
    try {
      const doc = await input.readDoc(candidate.url);
      const content = sanitizeUntrustedBlock(doc.content, ADVANCE_DOC_MAX_CHARS);
      if (!content.trim()) {
        gaps.push({ label: candidate.label, url: candidate.url, reason: "缺文档（文档为空）" });
        continue;
      }
      const label = sanitizeUntrustedBlock(
        doc.title ?? candidate.label,
        ADVANCE_DOC_LABEL_MAX_CHARS,
      );
      docs.push({ label, url: candidate.url, content });
    } catch (error) {
      const code = errorCodeOf(error);
      gaps.push({ label: candidate.label, url: candidate.url, reason: gapReasonOf(code) });
    }
  }
  return { docs, evidence, gaps };
}
