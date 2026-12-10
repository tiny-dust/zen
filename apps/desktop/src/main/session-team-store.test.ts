import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ root: "" }));
vi.mock("./zen-dir", () => ({ zenRoot: () => state.root }));
import { createSessionTeam, loadSessionTeams, setSessionTeamEmitter } from "./session-team-store";

const input = { name: "方案评审", roles: [{ name: "架构", role: "关注边界" }, { name: "测试", role: "检查回归" }] };
beforeEach(async () => { state.root = await mkdtemp(join(tmpdir(), "zen-session-teams-")); });
afterEach(async () => { setSessionTeamEmitter(() => undefined); await rm(state.root, { recursive: true, force: true }); });

describe("会话团队持久化", () => {
  it("无需全局专家即可创建角色，重读恢复且会话隔离", async () => {
    const emit = vi.fn();
    setSessionTeamEmitter(emit);
    const team = await createSessionTeam("a/../b:session", input, []);
    expect(await loadSessionTeams("a/../b:session")).toEqual([team]);
    expect(await loadSessionTeams("b")).toEqual([]);
    expect(emit).toHaveBeenCalledWith(team);
    await expect(readFile(join(state.root, "experts.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(state.root, "teams.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("并发创建不会覆盖另一个团队", async () => {
    const teams = await Promise.all([createSessionTeam("a", input, []), createSessionTeam("a", { ...input, name: "实现评审" }, [])]);
    expect(await loadSessionTeams("a")).toEqual(teams);
  });
  it("拒绝不可用专家、重复角色或模糊来源", async () => {
    await expect(createSessionTeam("a", { name: "x", memberIds: ["a", "b"] }, [])).rejects.toThrow("专家不可用");
    await expect(createSessionTeam("a", { ...input, roles: [input.roles[0]!, input.roles[0]!] }, [])).rejects.toThrow("不同成员");
    await expect(createSessionTeam("a", { ...input, memberIds: ["a", "b"] }, [])).rejects.toThrow("请选择");
    expect(await loadSessionTeams("a")).toEqual([]);
  });
});
