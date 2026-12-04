/**
 * 专家模式硬约束：开启后主 Agent 不能跳过派发、自己把任务做完。
 *
 * 判定只看调度器真实创建的实例数——回复里写了「由某专家负责」不算派发。
 * 纠正只做一次：模型坚持不派发时也要正常收尾，不能把会话卡在循环里。
 */
export function shouldForceExpertDelegation(input: {
  expertMode: boolean;
  multiAgent: boolean;
  /** 插入 run 属原任务的补充指令，不是新任务，不重复派发 */
  inserting: boolean;
  /** 调度器已创建的子 Agent 实例数 */
  delegated: number;
  /** 已纠正过一次 */
  nudged: boolean;
}): boolean {
  return (
    input.expertMode &&
    input.multiAgent &&
    !input.inserting &&
    !input.nudged &&
    input.delegated === 0
  );
}

/**
 * 纠正消息以 user 轮追加：instructions 必须字节稳定才能命中 prompt 缓存，
 * 不能把这条规则写进系统提示。
 */
export const EXPERT_DELEGATION_NUDGE = [
  "[专家模式] 本轮已开启专家模式，派发是硬约束：必须先用 spawnAgent 把任务派给匹配的专家子 Agent，再基于它的结果交付。",
  "现在还没有创建任何专家执行实例。请立即派发；没有匹配专家时可用通用子 Agent 并在结果里说明，派发失败或当前运行时不支持时明确说明原因，不要自己直接交付。",
].join("\n");
