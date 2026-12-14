import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExpertProfile, ExpertTeam } from "@vela/shared";

const state = vi.hoisted(() => ({ root: "" }));

vi.mock("./zen-dir", () => ({
  zenRoot: () => state.root,
}));

import { saveExperts } from "./expert-store";
import { deleteTeam, loadTeams, resolveTeams, saveTeams, validateTeam } from "./team-store";

function expert(id: string, overrides: Partial<ExpertProfile> = {}): ExpertProfile {
  return {
    id,
    name: `专家-${id}`,
    scope: "页面实现",
    instructions: "",
    model: null,
    enabled: true,
    ...overrides,
  };
}

function team(overrides: Partial<ExpertTeam> = {}): ExpertTeam {
  return {
    id: "team-1",
    name: "研发小组",
    memberIds: ["expert-a", "expert-b"],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

async function seedExperts(...ids: string[]): Promise<void> {
  await saveExperts(ids.map((id) => expert(id)));
}

describe("team-store", () => {
  beforeEach(async () => {
    state.root = mkdtempSync(join(tmpdir(), "zen-teams-"));
    await seedExperts("expert-a", "expert-b", "expert-c");
  });

  afterEach(() => {
    rmSync(state.root, { recursive: true, force: true });
  });

  it("保存后读取往返一致，成员 id 去重但保序", async () => {
    const saved = await saveTeams([team({ memberIds: ["expert-a", "expert-b", "expert-a"] })]);
    expect(saved[0]!.memberIds).toEqual(["expert-a", "expert-b"]);
    expect(await loadTeams()).toEqual(saved);
    const raw = JSON.parse(readFileSync(join(state.root, "teams.json"), "utf8"));
    expect(Array.isArray(raw)).toBe(true);
  });

  it("保存拒绝重名、重复 id 与非 2–6 人成员数，且不覆盖已保存配置", async () => {
    await saveTeams([team()]);
    await expect(
      saveTeams([team(), team({ id: "team-2" })]),
    ).rejects.toThrow("名称重复：研发小组");
    await expect(
      saveTeams([team(), team({ name: "另一队" })]),
    ).rejects.toThrow("id 重复：team-1");
    await expect(
      saveTeams([team({ memberIds: ["expert-a"] })]),
    ).rejects.toThrow("成员需 2–6 人");
    // 去重后 7 人超上限：必须报错，不能被去重悄悄放行
    await expect(
      saveTeams([
        team({
          // 7 个不同 id（超上限），与「成员不存在」区分：人数校验先失败
          memberIds: [
            "expert-a",
            "expert-b",
            "expert-c",
            "expert-d",
            "expert-e",
            "expert-f",
            "expert-g",
          ],
        }),
      ]),
    ).rejects.toThrow("成员需 2–6 人");
    expect(await loadTeams()).toEqual([team()]);
  });

  it("保存拒绝不存在的成员 id", async () => {
    await expect(
      saveTeams([team({ memberIds: ["expert-a", "expert-missing"] })]),
    ).rejects.toThrow("成员不存在：expert-missing");
    expect(await loadTeams()).toEqual([]);
  });

  it("删除专家后团队引用被过滤；不足两人时整队不再返回，原文件不动", async () => {
    await seedExperts("expert-a", "expert-b", "expert-c");
    await saveTeams([team({ memberIds: ["expert-a", "expert-b", "expert-c"] })]);
    // 删掉一名成员：剩下两人，团队仍可用且引用已清理
    await seedExperts("expert-a", "expert-b");
    expect((await loadTeams())[0]!.memberIds).toEqual(["expert-a", "expert-b"]);
    // 再删一名：过滤后不足 2 人，团队不返回；磁盘仍是原配置
    await seedExperts("expert-a");
    expect(await loadTeams()).toEqual([]);
    const raw = JSON.parse(readFileSync(join(state.root, "teams.json"), "utf8")) as ExpertTeam[];
    expect(raw[0]!.memberIds).toEqual(["expert-a", "expert-b", "expert-c"]);
  });

  it("resolveTeams 只做引用对齐，不改原对象", () => {
    const input = [team({ memberIds: ["expert-a", "expert-b", "expert-c"] })];
    const resolved = resolveTeams(input, new Set(["expert-a", "expert-c"]));
    expect(resolved[0]!.memberIds).toEqual(["expert-a", "expert-c"]);
    expect(input[0]!.memberIds).toEqual(["expert-a", "expert-b", "expert-c"]);
  });

  it("坏 JSON 返回空数组且不回写；单条非法只丢该条", async () => {
    writeFileSync(join(state.root, "teams.json"), "{ not json", "utf8");
    expect(await loadTeams()).toEqual([]);
    expect(readFileSync(join(state.root, "teams.json"), "utf8")).toBe("{ not json");

    writeFileSync(
      join(state.root, "teams.json"),
      JSON.stringify([team(), { id: "", name: "空 id" }, team({ id: "team-2", name: "研发小组" })]),
      "utf8",
    );
    // 第二条非法丢弃；第三条与第一条重名 → 只留首条
    expect((await loadTeams()).map((item) => item.id)).toEqual(["team-1"]);
  });

  it("validateTeam 拒绝缺成员列表与非法字段类型", () => {
    expect(() => validateTeam({ id: "t", name: "n" })).toThrow("缺少成员列表");
    expect(() => validateTeam({ id: "t", name: "n", memberIds: ["a", 1] })).toThrow(
      "成员 id 必须是非空字符串",
    );
    expect(() => validateTeam({ id: "t", name: "n", memberIds: ["a", "b"], instructions: 1 })).toThrow(
      "团队指令必须是字符串",
    );
  });

  it("deleteTeam 只摘除指定 id；不存在的 id 不写盘", async () => {
    await saveTeams([team(), team({ id: "team-2", name: "另一队" })]);
    const remaining = await deleteTeam("team-1");
    expect(remaining.map((item) => item.id)).toEqual(["team-2"]);
    expect(await deleteTeam("team-none")).toEqual(remaining);
    await expect(deleteTeam("   ")).rejects.toThrow("删除需要团队 id");
  });
});
