import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ExpertProfile } from "@vela/shared";

import { zenRoot } from "./zen-dir";

/**
 * 专家配置落盘 ~/.zen/experts.json（用户域，与 agent 设置分离）。
 * 读写都做 schema 校验：读时丢弃非法条目、文件损坏返回空数组且不回写；
 * 写时任一非法条目直接报错，宁可保存失败也不落半套配置。
 */

/** 字段长度上限：AI 配置层也按同一口径校验生成结果，避免保存时才报错 */
export const MAX_NAME = 40;
export const MAX_SCOPE = 200;
export const MAX_INSTRUCTIONS = 6000;

function expertsFile(): string {
  return join(zenRoot(), "experts.json");
}

function invalid(reason: string): Error {
  return new Error(`专家配置无效：${reason}`);
}

/** 单条校验：非法抛错；合法返回 trim 后的副本 */
export function validateExpert(value: unknown): ExpertProfile {
  if (!value || typeof value !== "object") {
    throw invalid("条目必须是对象");
  }
  const raw = value as Partial<ExpertProfile>;
  if (typeof raw.id !== "string" || !raw.id.trim()) {
    throw invalid("id 不能为空");
  }
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    throw invalid(`「${raw.id}」缺少名称`);
  }
  if (raw.name.length > MAX_NAME) {
    throw invalid(`「${raw.id}」名称超过 ${MAX_NAME} 字`);
  }
  if (raw.scope != null && typeof raw.scope !== "string") {
    throw invalid(`「${raw.id}」适用范围必须是字符串`);
  }
  if ((raw.scope ?? "").length > MAX_SCOPE) {
    throw invalid(`「${raw.id}」适用范围超过 ${MAX_SCOPE} 字`);
  }
  if (raw.instructions != null && typeof raw.instructions !== "string") {
    throw invalid(`「${raw.id}」角色指令必须是字符串`);
  }
  if ((raw.instructions ?? "").length > MAX_INSTRUCTIONS) {
    throw invalid(`「${raw.id}」角色指令超过 ${MAX_INSTRUCTIONS} 字`);
  }
  if (typeof raw.enabled !== "boolean") {
    throw invalid(`「${raw.id}」enabled 必须是布尔值`);
  }
  let model: ExpertProfile["model"] = null;
  if (raw.model != null) {
    const { providerId, modelId } = raw.model as { providerId?: unknown; modelId?: unknown };
    if (typeof providerId !== "string" || !providerId.trim() || typeof modelId !== "string" || !modelId.trim()) {
      throw invalid(`「${raw.id}」模型必须是 {providerId, modelId}`);
    }
    model = { providerId: providerId.trim(), modelId: modelId.trim() };
  }
  return {
    id: raw.id.trim(),
    name: raw.name.trim(),
    scope: (raw.scope ?? "").trim(),
    instructions: (raw.instructions ?? "").trim(),
    model,
    enabled: raw.enabled,
  };
}

/** 读取侧宽容清洗：非法条目跳过（手改文件 / 旧版本残留），整文件损坏返回空数组 */
export function sanitizeExperts(input: unknown): ExpertProfile[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const result: ExpertProfile[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    try {
      const expert = validateExpert(item);
      if (seen.has(expert.id)) {
        continue;
      }
      seen.add(expert.id);
      result.push(expert);
    } catch {
      // 单条非法只丢该条
    }
  }
  return result;
}

/** 保存前严格校验：id 重复 / 任一非法条目 → 报错，不写盘 */
export function normalizeExpertsForSave(input: unknown): ExpertProfile[] {
  if (!Array.isArray(input)) {
    throw invalid("必须是数组");
  }
  const result = input.map((item) => validateExpert(item));
  const ids = new Set<string>();
  for (const expert of result) {
    if (ids.has(expert.id)) {
      throw invalid(`id 重复：${expert.id}`);
    }
    ids.add(expert.id);
  }
  return result;
}

export async function loadExperts(): Promise<ExpertProfile[]> {
  try {
    const raw = await readFile(expertsFile(), "utf8");
    return sanitizeExperts(JSON.parse(raw));
  } catch {
    // 损坏 / 不存在：返回空数组，不覆盖原文件（下次保存才重写）
    return [];
  }
}

/** 原子写回：临时文件 + rename，进程中断不会留下半个 JSON */
export async function saveExperts(input: unknown): Promise<ExpertProfile[]> {
  const experts = normalizeExpertsForSave(input);
  await mkdir(zenRoot(), { recursive: true });
  const file = expertsFile();
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(experts, null, 2), "utf8");
  await rename(temp, file);
  return experts;
}

/** 内置模板：仅作设置页新建专家的起点，不落盘、默认停用 */
export function expertTemplates(): ExpertProfile[] {
  return [
    {
      id: "tpl-frontend",
      name: "前端专家",
      scope: "页面与组件实现、状态管理、样式与交互还原、前端性能与可访问性",
      instructions: [
        "负责前端实现：先读项目约定与现有组件库，沿用既有结构与命名，优先复用已有组件而不是新造。",
        "职责边界：只改前端相关文件；接口契约按后端/现有 API 使用，发现契约问题先报告，不擅自改后端实现。",
        "交付物：可运行的改动、受影响的文件清单、关键交互/边界状态说明、已执行的检查或测试结果。",
        "风格与可访问性按项目规范执行；不确定的设计取舍在结果里列出并给出建议，不自行扩大范围。",
      ].join("\n"),
      model: null,
      enabled: false,
    },
    {
      id: "tpl-backend",
      name: "后端专家",
      scope: "接口与数据模型设计、服务端逻辑、校验与错误处理、数据库读写与迁移",
      instructions: [
        "负责服务端实现：先确认现有接口契约、数据模型与错误码约定，再以最小改动实现。",
        "职责边界：不擅自改前端展示逻辑；跨层改动先说明影响面。校验、鉴权、错误处理不得省略。",
        "交付物：改动文件与行号、接口/数据结构变化说明、迁移或兼容性影响、执行过的测试结果。",
        "对破坏性变更（删除/覆盖数据、改既有语义）必须先报告并等待确认，不直接执行。",
      ].join("\n"),
      model: null,
      enabled: false,
    },
    {
      id: "tpl-devops",
      name: "运维专家",
      scope: "构建与发布配置、CI/CD、部署脚本、环境与依赖排查、日志与故障定位",
      instructions: [
        "负责构建/部署/环境侧问题：先只读排查（配置、日志、进程、端口），定位根因再动手。",
        "职责边界：不修改业务逻辑；涉及生产环境、凭据、系统配置或删除操作的命令必须先说明风险并取得确认。",
        "交付物：根因结论、执行的命令与输出摘要、改动文件、回滚方式、验证结果。",
        "不把凭据写进日志或文件；临时文件只放 ~/.vela/cache。",
      ].join("\n"),
      model: null,
      enabled: false,
    },
    {
      id: "tpl-uiux",
      name: "UI/UX 专家",
      scope: "界面结构与视觉层级评审、交互流程、文案与空/错/加载状态、可用性与一致性检查",
      instructions: [
        "负责体验与视觉评审：先明确目标用户与使用场景，再对照现有设计规范给出可执行结论。",
        "职责边界：只做评审与建议（必要时改前端样式文件）；不改业务逻辑，不引入新依赖或新组件库。",
        "交付物：按严重度排序的问题清单（现象 / 影响 / 建议）、涉及的文件与行号、需要产品决策的分歧点。",
        "关注可访问性（对比度、焦点、键盘操作）与响应式边界；结论具体到组件与状态，不给空泛评价。",
      ].join("\n"),
      model: null,
      enabled: false,
    },
  ];
}
