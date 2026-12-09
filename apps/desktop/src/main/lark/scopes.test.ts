import { describe, expect, it } from "vitest";

import {
  DISABLED_WORK_SOURCES,
  gateForSource,
  UNVERIFIED_SOURCES,
  WORK_SOURCE_SCOPES,
} from "./scopes";

describe("gateForSource：已停用来源永不发请求", () => {
  it("群 @我 / 私聊 / 会议纪要：无论授权什么都返回 source_disabled", () => {
    const everything = [
      ...Object.values(WORK_SOURCE_SCOPES).flat(),
      "project:project:read",
    ];
    for (const source of ["group_mention", "dm", "meeting_minutes"] as const) {
      for (const granted of [everything, new Set(everything), []]) {
        expect(gateForSource(source, granted)).toEqual({
          ok: false,
          reason: "source_disabled",
          missing: [],
        });
      }
    }
    // 停用清单与 shared 的来源枚举同源：这三个来源不再读取
    expect([...DISABLED_WORK_SOURCES]).toEqual(["group_mention", "dm", "meeting_minutes"]);
  });

  it("scope 表保留作为能力记录（重新接回来源时按原口径判定）", () => {
    expect(WORK_SOURCE_SCOPES.group_mention).toEqual(["search:message"]);
    expect(WORK_SOURCE_SCOPES.dm).toContain("im:message.p2p_msg:get_as_user");
    expect(WORK_SOURCE_SCOPES.meeting_minutes).toContain("minutes:minutes.artifacts:read");
  });
});

describe("gateForSource：飞书项目走 meegle，不看 lark scope", () => {
  it("没有空间也没有旧链接：scope_unverified（由收集入口报 project_not_configured）", () => {
    const everything = [...Object.values(WORK_SOURCE_SCOPES).flat(), "project:project:read"];
    for (const granted of [everything, new Set(everything), []]) {
      expect(gateForSource("feishu_project", granted)).toEqual({
        ok: false,
        reason: "scope_unverified",
        missing: [],
      });
    }
    expect(WORK_SOURCE_SCOPES.feishu_project).toEqual([]);
    expect(UNVERIFIED_SOURCES.has("feishu_project")).toBe(true);
  });

  it("已选空间：放行（读取能力与失败原因由 meegle 实现自己报）", () => {
    expect(gateForSource("feishu_project", [], { projectKey: "proj_a" })).toEqual({ ok: true });
    expect(gateForSource("feishu_project", [], { projectKey: "  " })).toEqual({
      ok: false,
      reason: "scope_unverified",
      missing: [],
    });
  });

  it("只留旧链接（没迁移成空间）：project_unsupported，提示去重新选空间", () => {
    expect(
      gateForSource("feishu_project", [], { projectUrl: "https://project.feishu.cn/x/y" }),
    ).toEqual({ ok: false, reason: "project_unsupported", missing: [] });
  });
});
