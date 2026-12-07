/**
 * 飞书项目（Meegle）读取的注入点。
 *
 * 现状（2026-12 本机核实）：`which meegle meegle-cli` 均不存在，技能目录也没有
 * Meegle 相关封装，因此**没有任何已验证的项目读取接口**：
 * - 不伪造需求/缺陷；
 * - 不把「没接通」报成「成功 0 条」；
 * - 只返回可识别的原因码，由收集记录如实展示，并提示需要安装 CLI 并完成授权。
 *
 * 以后接入时只要替换本函数实现（或把它注入成 CollectorDeps.readProjectWorkItems），
 * 收集与推进链路不需要再改。
 */

/** 本机没有可用的项目读取能力（未安装 meegle-cli / 能力未验证） */
export const PROJECT_UNSUPPORTED = "project_unsupported";
/** 装了 CLI，但当前账号没有项目授权 / 资源不可见 */
export const PROJECT_NOT_AUTHORIZED = "project_not_authorized";

export type ProjectWorkItemKind = "requirement" | "defect";

/** 项目工作项：字段与 WorkItemDraft 需求一致，接入时直接映射，不落原文 */
export interface ProjectWorkItem {
  /** 工作项 ID（稳定去重键） */
  id: string;
  title: string;
  goal: string;
  kind: ProjectWorkItemKind;
  status: string | null;
  /** 本人关联依据：负责人 / 当前处理人 */
  ownerEvidence: string;
  /** 原始工作项链接 */
  url: string;
}

/**
 * 读取与本人相关的未完成需求/缺陷。
 * `scope` 固定为「负责人或当前处理人为本人」，不遍历项目全量工作项。
 */
export async function readProjectWorkItems(url: string): Promise<ProjectWorkItem[]> {
  void url;
  throw new Error(PROJECT_UNSUPPORTED);
}

/** 项目来源未接通时给用户的可执行提示（界面/收集记录共用，不含任何凭据） */
export const PROJECT_UNSUPPORTED_HINT =
  "项目读取未接通：需要在本机安装 meegle-cli 并在桌面完成项目授权后才会读取需求与缺陷。";
