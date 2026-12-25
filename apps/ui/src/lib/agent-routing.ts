import {
  isLocalFrameworkId, routeModel,
  type LocalFrameworkId, type ModelRoutingCandidate, type ModelRoutingRequest, type ModelRoutingRuleId,
} from "@vela/shared";

export interface AgentRoutingCandidate extends ModelRoutingCandidate {
  /** 登录类凭证仅由 Vela 内置框架使用。 */
  nativeOnly?: boolean;
}

export interface AgentRoutingRequest extends ModelRoutingRequest {
  hasAttachments?: boolean;
  hasElementMarks?: boolean;
  /** 例如已指定 Plan/Act 阶段模型。 */
  requireNative?: boolean;
  preferReasoning?: boolean;
  previous?: AgentRoutingDecision;
  continuation?: boolean;
}

export interface AgentRoutingDecision {
  framework: LocalFrameworkId;
  providerId: string;
  modelId: string;
  collaborationEnabled: boolean;
  reason: "default" | "team" | "review" | "research" | "workflow" | "native" | "continue";
  rules: ModelRoutingRuleId[];
}

// 团队讨论会增加调用量。优先识别否定和咨询，不能只因提到「团队」就开启。
const SOLO_ZH = /(?:不要|不用|无需|不需要|禁止|别|关闭|禁用|不开).{0,8}(?:团队|组队|协作|并行|多人|多[个位]?\s*(?:专家|代理|agent))|单人(?:模式|处理|执行|完成)/i;
const SOLO_EN = /\b(?:no|without|disable|avoid|do not|don't)\b.{0,18}\b(?:team|collaboration|multiple agents)\b|\b(?:solo|single[- ]agent)\b/i;
const TEAM_ZH = /(?:启用|开启|打开|使用|让|请|用|调动|组织)\s*(?:团队|多人协作|多[个位]?\s*(?:专家|代理|agent))|^(?:团队模式|团队协作|组队)(?:$|[，,：:\s]|处理|完成|执行)/i;
const TEAM_EN = /\b(?:enable|use|start|involve|assemble)\s+(?:(?:a|the)\s+)?(?:team|multiple agents)\b/i;
const QUESTION = /是否|如何|怎么(?:样|去|才)?(?:开|用|启用|关闭)|什么是|是什么|[吗么][?？]?$|\b(?:whether|what is|how (?:can|do|to))\b/i;
const PARALLEL = /并行(?!计算|请求)|分工|分别(?:负责|开发|实现)|\b(?:in parallel|parallelize|independently)\b/i;
const DOMAINS = [
  /前端|前后端|\b(?:front[- ]?end|ui)\b/i,
  /后端|服务端|\b(?:back[- ]?end|server)\b/i,
  /数据库|数据迁移|\bdatabase\b/i,
  /测试|验收|\b(?:tests?|testing|qa)\b/i,
  /文档|\b(?:docs|documentation)\b/i,
];
const DELIVERY = /开发|实现|迁移|重构|落地|交付|搭建|\b(?:build|implement|migrate|refactor|deliver)\b/i;
const COMPLEX = /架构|排查|根因|故障|重构|修复|排障|调试|性能|优化|设计方案|\b(?:architect|debug|refactor|diagnose|optimi[sz]e)\b/i;
const LIGHT_MODEL = /(?:^|[\s._\/-])(?:flash|mini|lite|nano|haiku)(?:$|[\s._\/-])/i;
const FOLLOW_UP = /^(?:请?继续|接着|按(?:照)?(?:刚才|上一步|上一轮|原|这个|你的)(?:的)?(?:计划|方案|建议|推荐)|(?:please )?(?:continue|resume|go on|keep going)\b)/i;

/** User instructions constrain Plan. Heuristic estimates remain overridable. */
export function explicitTeamPreference(text: string): boolean | undefined {
  if (SOLO_ZH.test(text) || SOLO_EN.test(text)) return false;
  if (!QUESTION.test(text) && (TEAM_ZH.test(text) || TEAM_EN.test(text))) return true;
}

function needsTeam(text: string, previous?: AgentRoutingDecision): boolean {
  const explicit = explicitTeamPreference(text);
  if (explicit != null) return explicit;
  if (previous?.collaborationEnabled) return true;
  if (QUESTION.test(text)) return false;
  const domains = DOMAINS.filter(pattern => pattern.test(text)).length;
  // Cross-stack delivery involving a third area such as migration or tests
  // warrants collaboration even if the request doesn't specify how to divide it.
  return (domains >= 2 && PARALLEL.test(text)) || (domains >= 3 && DELIVERY.test(text));
}

const WORKFLOW = /(?:处理|跟进|完成|执行|解决).{0,10}工单|多阶段(?:执行|任务|实施)|端到端(?:交付|实施)|\b(?:resolve|process|implement|work on)\b.{0,16}\bticket\b|\bmulti-stage workflow\b/i;
const RESEARCH = /调研|深入研究|收集.{0,12}(?:资料|证据)|\b(?:research|literature survey|compare sources)\b/i;
const REVIEW = /代码(?:审查|评审)|(?:审查|评审|审阅).{0,10}(?:代码|改动|变更|PR|提交)|只读(?:检查|分析|审查)|\b(?:code review|review (?:the |this )?(?:code|patch|diff|pr|changes))\b/i;

function taskFramework(text: string): LocalFrameworkId {
  if (WORKFLOW.test(text)) return "deepseek-superagent-local";
  if (RESEARCH.test(text)) return "deep-agents";
  if (REVIEW.test(text)) return "openai-agents";
  return "vela";
}

const FRAMEWORK_REASON = {
  vela: "default",
  "openai-agents": "review",
  "deep-agents": "research",
  "deepseek-superagent-local": "workflow",
} as const;

/** Auto 只在调用方提供的已启用候选中选择。能力不满足时不回退到无工具或无视觉的模型。 */
export function routeAgent(candidates: AgentRoutingCandidate[], request: AgentRoutingRequest): AgentRoutingDecision | null {
  const eligible = candidates.filter(({ capabilities }) =>
    capabilities?.toolCall === true && (!request.hasImages || capabilities.vision === true),
  );
  if (!eligible.length) return null;

  const text = request.text.trim();
  const previous = (request.continuation || FOLLOW_UP.test(text)) && isLocalFrameworkId(request.previous?.framework)
    ? request.previous : undefined;
  const team = needsTeam(text, previous);
  const preferred = previous?.framework ?? taskFramework(text);
  const native = request.requireNative || request.hasImages || request.hasAttachments || request.hasElementMarks;
  const adapters = eligible.filter(candidate => !candidate.nativeOnly);
  const framework = team || native || !adapters.length ? "vela" : preferred;
  const pool = framework === "vela" ? eligible : adapters;

  // 非内置框架的检查点按供应商与模型隔离，续跑时尽量保持同一对话。
  const retained = previous && pool.find(item => item.providerId === previous.providerId && item.modelId === previous.modelId);
  // A short instruction to a team or specialist still requires reasoning. Use
  // the shared model scorer within that tier, including its long-context ranking.
  const complex = team || preferred !== "vela" || COMPLEX.test(text) || DELIVERY.test(text) || request.preferReasoning;
  const reasoning = complex ? pool.filter(item => item.capabilities?.reasoning) : [];
  // Flash and Pro may both advertise reasoning. Break equal scores in favor of
  // the full model for complex work, leaving the normal scorer in charge of context size.
  const ranked = reasoning.length
    ? reasoning.sort((a, b) => Number(LIGHT_MODEL.test(a.modelId)) - Number(LIGHT_MODEL.test(b.modelId)))
    : pool;
  // Once classified as complex, skip the scorer's short-text heuristic.
  const model = routeModel(retained ? [retained] : ranked, {
    ...request, text: complex ? "" : text, needsTools: true,
  });
  if (!model) return null;
  const rules = complex ? model.rules.filter(rule => rule !== "fallback") : model.rules;
  if (complex && !rules.includes("reasoning-task")) rules.push("reasoning-task");
  let reason: AgentRoutingDecision["reason"] = FRAMEWORK_REASON[framework];
  if (previous?.framework === framework && retained && previous.collaborationEnabled === team) {
    reason = "continue";
  } else if (team) reason = "team";
  else if (native || framework !== preferred) reason = "native";
  return {
    framework,
    providerId: model.providerId,
    modelId: model.modelId,
    collaborationEnabled: team,
    reason,
    rules: reason === "continue" ? [] : rules,
  };
}
