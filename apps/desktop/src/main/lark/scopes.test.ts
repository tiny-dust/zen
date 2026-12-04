import { describe, expect, it } from "vitest";

import { gateForSource, UNVERIFIED_SOURCES, WORK_SOURCE_SCOPES } from "./scopes";

describe("gateForSource：调用前先比对已授权 scope", () => {
  it("私聊只授了 search:message → 缺 p2p 正文 scope，不发请求", () => {
    const gate = gateForSource("dm", ["search:message"]);
    expect(gate.ok).toBe(false);
    if (gate.ok) {
      throw new Error("gate 不应放行");
    }
    expect(gate.reason).toBe("scope_not_granted");
    expect(gate.missing).toContain("im:message.p2p_msg:get_as_user");
    // 已授权的 scope 不该出现在 missing 里
    expect(gate.missing).not.toContain("search:message");
    expect(gate.missing).toHaveLength(1);
  });

  it("妙记只授了检索 scope → 仍缺 artifacts（检索与读正文分别核验）", () => {
    const gate = gateForSource("meeting_minutes", ["minutes:minutes.search:read"]);
    expect(gate.ok).toBe(false);
    if (gate.ok) {
      throw new Error("gate 不应放行");
    }
    expect(gate.reason).toBe("scope_not_granted");
    expect(gate.missing).toContain("minutes:minutes.artifacts:read");
    expect(gate.missing).not.toContain("minutes:minutes.search:read");
  });

  it("飞书项目：给任意能想得到的 scope 都恒为 scope_unverified", () => {
    const everything = [
      ...Object.values(WORK_SOURCE_SCOPES).flat(),
      "project:project:read",
      "meegle:workitem:read",
      "bitable:app:readonly",
    ];
    for (const granted of [everything, new Set(everything), []]) {
      expect(gateForSource("feishu_project", granted)).toEqual({
        ok: false,
        reason: "scope_unverified",
        missing: [],
      });
    }
    // 声明为空 scope 集，「缺哪个」没有可说的，给空数组而不是编一个
    expect(WORK_SOURCE_SCOPES.feishu_project).toEqual([]);
    expect(UNVERIFIED_SOURCES.has("feishu_project")).toBe(true);
  });

  it("三个可放行来源：scope 齐了才 ok，缺一个就不放行", () => {
    const full = [
      "search:message",
      "im:message.p2p_msg:get_as_user",
      "minutes:minutes.search:read",
      "minutes:minutes.artifacts:read",
    ];
    for (const source of Object.keys(WORK_SOURCE_SCOPES) as Array<keyof typeof WORK_SOURCE_SCOPES>) {
      if (UNVERIFIED_SOURCES.has(source)) {
        continue;
      }
      expect(gateForSource(source, full)).toEqual({ ok: true });
      for (const scope of WORK_SOURCE_SCOPES[source]) {
        const without = full.filter((item) => item !== scope);
        const gate = gateForSource(source, without);
        expect(gate.ok).toBe(false);
        if (!gate.ok) {
          expect(gate.missing).toEqual([scope]);
        }
      }
    }
  });

  it("接受数组或 Set，且不修改入参", () => {
    const grantedArray = ["search:message"];
    expect(gateForSource("group_mention", grantedArray)).toEqual({ ok: true });
    expect(grantedArray).toEqual(["search:message"]);

    const grantedSet = new Set(["search:message"]);
    expect(gateForSource("group_mention", grantedSet)).toEqual({ ok: true });
    expect([...grantedSet]).toEqual(["search:message"]);
  });

  it("scope 名大小写敏感：大小写不同不算已授权", () => {
    const gate = gateForSource("group_mention", ["Search:Message"]);
    expect(gate.ok).toBe(false);
  });
});
