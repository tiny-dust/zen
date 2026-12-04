import { describe, expect, it } from "vitest";

import { shouldForceExpertDelegation } from "./expert-enforcement";

/**
 * 专家模式的派发硬约束：只看调度器真实创建的实例数，
 * 「回复里写了由某专家负责」不算派发。
 */
describe("shouldForceExpertDelegation", () => {
  const base = { expertMode: true, multiAgent: true, inserting: false, delegated: 0, nudged: false };

  it("开启专家模式且一个实例都没创建：要求派发", () => {
    expect(shouldForceExpertDelegation(base)).toBe(true);
  });

  it("关闭专家模式：不干预", () => {
    expect(shouldForceExpertDelegation({ ...base, expertMode: false })).toBe(false);
  });

  it("运行时不支持多 Agent（无调度器）：不干预", () => {
    expect(shouldForceExpertDelegation({ ...base, multiAgent: false })).toBe(false);
  });

  it("已经创建过实例：放行交付", () => {
    expect(shouldForceExpertDelegation({ ...base, delegated: 1 })).toBe(false);
  });

  it("纠正过一次：不再纠正，避免无限循环", () => {
    expect(shouldForceExpertDelegation({ ...base, nudged: true })).toBe(false);
  });

  it("插入 run 是补充指令不是新任务：不重复派发", () => {
    expect(shouldForceExpertDelegation({ ...base, inserting: true })).toBe(false);
  });
});
