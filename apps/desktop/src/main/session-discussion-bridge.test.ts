import { beforeEach, expect, it, vi } from "vitest";
const service = vi.hoisted(() => ({ createDiscussion: vi.fn(), getDiscussion: vi.fn(), cancelDiscussion: vi.fn() }));
vi.mock("./discussion-service", () => ({ discussions: service }));
vi.mock("./session-team-store", () => ({ loadSessionTeams: vi.fn(async () => [
  { id: "ta", sessionId: "a", members: [{ id: "r1", name: "甲", role: "架构" }, { id: "r2", name: "乙", role: "验证" }] },
]) }));
import { createSessionDiscussionBridge } from "./session-discussion-bridge";

beforeEach(() => {
  service.createDiscussion.mockReset().mockResolvedValue({ id: "d1" });
  service.cancelDiscussion.mockReset().mockResolvedValue(undefined);
  service.getDiscussion.mockReset().mockReturnValue({ id: "d1", sessionId: "a", status: "running" });
});

it("只解析当前会话团队且未配置全局专家也能开始", async () => {
  const model = { providerId: "current", modelId: "session-model" };
  const bridge = createSessionDiscussionBridge("a", model);
  await bridge.start!({ topic: "方案", teamId: "ta", memberIds: [] });
  expect(service.createDiscussion).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "a", memberIds: ["r1", "r2"] }),
    expect.arrayContaining([expect.objectContaining({ id: "r1", enabled: true })]),
    model,
  );
  await expect(bridge.start!({ topic: "方案", teamId: "other", memberIds: [] })).rejects.toThrow("不属于当前会话");
  await expect(bridge.status!("other")).rejects.toThrow("不属于本次运行");
  await bridge.endRun!();
  expect(service.cancelDiscussion).toHaveBeenCalledWith("d1");
  expect(service.cancelDiscussion).not.toHaveBeenCalledWith("other");
});

it("停止期间迟到创建的讨论也会立即取消，不占住后续全局闸门", async () => {
  let resolve: (value: { id: string }) => void = () => undefined;
  service.createDiscussion.mockImplementation(() => new Promise((done) => { resolve = done; }));
  const bridge = createSessionDiscussionBridge("a");
  const start = bridge.start!({ topic: "方案", memberIds: ["e1", "e2"] });
  const rejected = expect(start).rejects.toThrow("迟到创建");
  await Promise.resolve();
  await bridge.endRun!();
  resolve({ id: "late" });
  await rejected;
  expect(service.cancelDiscussion).toHaveBeenCalledExactlyOnceWith("late");
});
