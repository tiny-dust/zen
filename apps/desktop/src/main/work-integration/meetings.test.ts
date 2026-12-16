import { describe, expect, it } from "vitest";

import type { RawMinutes } from "./extract";
import { matchMeetingsToItems, meetingEvidenceSource, meetingMatchScore } from "./meetings";

function minute(patch: Partial<RawMinutes> = {}): RawMinutes {
  return {
    minuteToken: "mt_1",
    title: "周会",
    ownerName: "张三",
    startedAt: 1_700_000_000_000,
    summary: "",
    todos: [],
    ...patch,
  };
}

describe("meetings：会议纪要只作为项目工单佐证", () => {
  it("标题命中才匹配：按标题/工单号找到对应工单，不匹配的返回空", () => {
    const meeting = minute({
      title: "运维平台周会",
      summary: "讨论了 OTA 差分升级的需求开发，补充登录页偶发白屏的排查结论",
    });
    const targets = [
      { itemId: "item-1", title: "OTA-Server 支持差分升级", workItemId: "7186768208" },
      { itemId: "item-2", title: "登录页偶发白屏", workItemId: "7186093248" },
      { itemId: "item-3", title: "调度平台机器人报错记录", workItemId: "7187000000" },
    ];
    const matches = matchMeetingsToItems([meeting], targets);
    expect(matches.map((match) => match.itemId).sort()).toEqual(["item-1", "item-2"]);
    expect(matches[0]?.source.kind).toBe("minutes");
    expect(matches[0]?.source.sourceId).toBe("mt_1");
  });

  it("摘要里提到工单 ID 也算命中", () => {
    const meeting = minute({ summary: "工单 7186093248 需要今天确认方案" });
    expect(
      meetingMatchScore(meeting, { itemId: "item-2", title: "无关标题", workItemId: "7186093248" }),
    ).toBe(1);
  });

  it("空内容会议不匹配任何工单", () => {
    const empty = minute({ title: "", summary: "", todos: [] });
    expect(meetingMatchScore(empty, { itemId: "item-1", title: "OTA 差分升级" })).toBe(0);
  });

  it("佐证来源带出处并脱敏截断，不落原文", () => {
    const source = meetingEvidenceSource(
      minute({
        title: "周会",
        summary: "确认 sk-abcdefghijklmnopqrstuvwx 与 /Users/reynold/app/out.log",
        todos: ["补单测", "更新文档"],
      }),
    );
    expect(source.sourceName).toBe("会议纪要·周会");
    expect(source.excerpt).toContain("总结：");
    expect(source.excerpt).toContain("待办：补单测；更新文档");
    expect(source.excerpt).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(source.excerpt).not.toContain("/Users/reynold");
    expect(source.url).toBeNull();
  });
});
