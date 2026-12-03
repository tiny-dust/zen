import { describe, expect, it } from "vitest";

import { CliApprovals } from "./cli-approvals";

/**
 * 外部 CLI 审批关联规则：只认同会话 + 同 approvalId；
 * 重复回执、旧轮次、其他会话都不能影响当前请求。
 */

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("CliApprovals", () => {
  it("用户同意时该请求拿到 true，其余请求不受影响", async () => {
    const approvals = new CliApprovals();
    const first = approvals.wait("s1", "a1");
    const second = approvals.wait("s1", "a2");

    expect(approvals.resolve("s1", "a1", true)).toBe(true);
    await expect(first).resolves.toBe(true);

    // 第二个仍在等
    expect(approvals.size).toBe(1);
    expect(approvals.resolve("s1", "a2", false)).toBe(true);
    await expect(second).resolves.toBe(false);
    expect(approvals.size).toBe(0);
  });

  it("其他会话的回执不作数，原请求继续等待", async () => {
    const approvals = new CliApprovals();
    const pending = approvals.wait("s1", "a1");

    expect(approvals.resolve("s2", "a1", true)).toBe(false);
    expect(approvals.size).toBe(1);

    expect(approvals.resolve("s1", "a1", false)).toBe(true);
    await expect(pending).resolves.toBe(false);
  });

  it("重复点击只生效一次，迟到的旧回执返回 false", async () => {
    const approvals = new CliApprovals();
    const pending = approvals.wait("s1", "a1");

    expect(approvals.resolve("s1", "a1", true)).toBe(true);
    // 第二次点击（例如 UI 连点）不能改写已经做出的决定
    expect(approvals.resolve("s1", "a1", true)).toBe(false);
    expect(approvals.resolve("s1", "a1", false)).toBe(false);
    await expect(pending).resolves.toBe(true);
  });

  it("未知 approvalId 返回 false，不会凭空结算", async () => {
    const approvals = new CliApprovals();
    expect(approvals.resolve("s1", "nope", true)).toBe(false);

    const pending = approvals.wait("s1", "a1");
    expect(approvals.resolve("s1", "other", true)).toBe(false);
    expect(approvals.size).toBe(1);
    approvals.clear("s1");
    await expect(pending).resolves.toBe(false);
  });

  it("一轮结束时该会话未决的请求全部按拒绝结算", async () => {
    const approvals = new CliApprovals();
    const first = approvals.wait("s1", "a1");
    const second = approvals.wait("s1", "a2");
    const other = approvals.wait("s2", "b1");

    approvals.clear("s1");
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
    // 别的会话不受影响
    expect(approvals.size).toBe(1);
    expect(approvals.resolve("s2", "b1", true)).toBe(true);
    await expect(other).resolves.toBe(true);
  });

  it("按轮清理：旧轮只结算自己登记的审批，新轮的卡仍有效", async () => {
    const approvals = new CliApprovals();
    const old = approvals.wait("s1", "a-old", "run-old");
    const fresh = approvals.wait("s1", "a-new", "run-new");

    approvals.clear("s1", "run-old");
    await expect(old).resolves.toBe(false);
    expect(approvals.size).toBe(1);
    // 新轮登记的审批还能被用户决定
    expect(approvals.resolve("s1", "a-new", true)).toBe(true);
    await expect(fresh).resolves.toBe(true);
  });

  it("同一 approvalId 重复登记时旧的按拒绝结算，不泄漏 Promise", async () => {
    const approvals = new CliApprovals();
    const stale = approvals.wait("s1", "a1");
    const fresh = approvals.wait("s1", "a1");

    await expect(stale).resolves.toBe(false);
    expect(approvals.size).toBe(1);
    expect(approvals.resolve("s1", "a1", true)).toBe(true);
    await expect(fresh).resolves.toBe(true);
  });

  it("等待中不产生定时器副作用（不阻塞事件循环退出）", async () => {
    const approvals = new CliApprovals();
    void approvals.wait("s1", "a1");
    await tick();
    expect(approvals.size).toBe(1);
    approvals.clear("s1");
  });
});
