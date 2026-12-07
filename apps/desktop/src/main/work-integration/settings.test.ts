import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ root: "" }));

vi.mock("../zen-dir", () => ({ zenRoot: () => state.root }));

import { DEFAULT_WORK_INTEGRATION_SETTINGS } from "@zen/shared";

import {
  markDocSourceScanned,
  readWorkIntegrationSettings,
  sanitizeDocSources,
  setProjectKeyResolver,
  writeWorkIntegrationSettings,
} from "./settings";

const settingsFile = () => join(state.root, "work-integration.json");

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), "zen-wi-settings-"));
  // 默认不跑真实 meegle：迁移解析器换成「解析不出来」，需要的用例自己覆盖
  setProjectKeyResolver(() => null);
});

afterEach(() => {
  setProjectKeyResolver(null);
  rmSync(state.root, { recursive: true, force: true });
});

describe("work-integration 设置读写", () => {
  it("旧 JSON 不存在：返回默认值，且不含已废弃字段", () => {
    const settings = readWorkIntegrationSettings();
    expect(settings).toEqual(DEFAULT_WORK_INTEGRATION_SETTINGS);
    expect(Object.keys(settings).sort()).toEqual([
      "accessDayPolicy",
      "autoAdvance",
      "docSources",
      "enabled",
      "intervalMinutes",
      "lookbackMinutes",
      "maxItemsPerRun",
      "projectKey",
      "projectName",
      "projectUrl",
      "workspacePath",
    ]);
    // 旧配置没有文档来源与项目空间
    expect(settings.docSources).toEqual([]);
    expect(settings.projectKey).toBeNull();
    expect(settings.projectName).toBeNull();
    expect(settings.projectUrl).toBeNull();
    // 旧配置没有该字段：默认「每天」，不改变原有收集节奏
    expect(settings.accessDayPolicy).toBe("all");
  });

  it("旧配置里的 chatScopes/chatNames/minutesEnabled 被忽略，其余字段保留", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        enabled: true,
        intervalMinutes: 90,
        chatScopes: ["oc_a"],
        chatNames: { oc_a: "项目群" },
        minutesEnabled: true,
        minutesScope: "both",
        autoAdvance: false,
        workspacePath: "/tmp/work",
        maxItemsPerRun: 10,
        lookbackMinutes: 120,
      }),
      "utf8",
    );

    const settings = readWorkIntegrationSettings();
    expect(settings).toEqual({
      enabled: true,
      intervalMinutes: 90,
      autoAdvance: false,
      workspacePath: "/tmp/work",
      maxItemsPerRun: 10,
      lookbackMinutes: 120,
      accessDayPolicy: "all",
      projectKey: null,
      projectName: null,
      projectUrl: null,
      docSources: [],
    });
    expect(Object.keys(settings)).not.toContain("chatScopes");
    expect(Object.keys(settings)).not.toContain("chatNames");
    expect(Object.keys(settings)).not.toContain("minutesEnabled");
    expect(Object.keys(settings)).not.toContain("minutesScope");
  });

  it("保存后不再回写已废弃字段", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        enabled: true,
        chatScopes: ["oc_a"],
        chatNames: { oc_a: "项目群" },
        minutesEnabled: true,
        minutesScope: "both",
      }),
      "utf8",
    );

    writeWorkIntegrationSettings({ enabled: false });

    const saved = JSON.parse(readFileSync(settingsFile(), "utf8")) as Record<string, unknown>;
    expect(saved).not.toHaveProperty("chatScopes");
    expect(saved).not.toHaveProperty("chatNames");
    expect(saved).not.toHaveProperty("minutesEnabled");
    expect(saved).not.toHaveProperty("minutesScope");
    expect(saved["enabled"]).toBe(false);
  });

  it("旧渲染层仍传废弃字段时，落盘前被丢弃", () => {
    const legacyPatch = {
      enabled: true,
      chatScopes: ["oc_a"],
      chatNames: { oc_a: "项目群" },
      minutesEnabled: true,
      minutesScope: "both",
    } as unknown as Parameters<typeof writeWorkIntegrationSettings>[0];

    writeWorkIntegrationSettings(legacyPatch);

    const saved = JSON.parse(readFileSync(settingsFile(), "utf8")) as Record<string, unknown>;
    expect(saved["enabled"]).toBe(true);
    expect(saved).not.toHaveProperty("chatScopes");
    expect(saved).not.toHaveProperty("minutesEnabled");
  });

  it("间隔与单次条数仍按下限/上限收敛", () => {
    const settings = writeWorkIntegrationSettings({ intervalMinutes: 1, maxItemsPerRun: 999 });
    expect(settings.intervalMinutes).toBe(15);
    expect(settings.maxItemsPerRun).toBe(60);
  });
});

describe("查询日期策略 accessDayPolicy", () => {
  it("合法枚举值能读回并从补丁落盘", () => {
    const written = writeWorkIntegrationSettings({ accessDayPolicy: "workday" });
    expect(written.accessDayPolicy).toBe("workday");
    expect(readWorkIntegrationSettings().accessDayPolicy).toBe("workday");

    writeWorkIntegrationSettings({ accessDayPolicy: "restday" });
    expect(readWorkIntegrationSettings().accessDayPolicy).toBe("restday");
  });

  it("配置文件里是非法值时丢弃，回落默认 all", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({ enabled: true, accessDayPolicy: "weekday" }),
      "utf8",
    );

    const settings = readWorkIntegrationSettings();
    expect(settings.accessDayPolicy).toBe("all");
    expect(settings.enabled).toBe(true);
  });

  it("补丁里是非法值时不改已有设置", () => {
    writeWorkIntegrationSettings({ accessDayPolicy: "workday" });
    const next = writeWorkIntegrationSettings({
      accessDayPolicy: "sometimes" as unknown as "all",
    });
    expect(next.accessDayPolicy).toBe("workday");
    expect(readWorkIntegrationSettings().accessDayPolicy).toBe("workday");
  });

  it("旧配置（没有该字段）保存回写时补成默认 all", () => {
    writeFileSync(settingsFile(), JSON.stringify({ enabled: true }), "utf8");
    writeWorkIntegrationSettings({ intervalMinutes: 30 });

    const saved = JSON.parse(readFileSync(settingsFile(), "utf8")) as Record<string, unknown>;
    expect(saved["accessDayPolicy"]).toBe("all");
  });
});

import type { WorkDocSource } from "@zen/shared";
import {
  MAX_WORK_DOC_SOURCES,
  normalizeWorkLinkUrl,
  normalizeWorkProjectUrl,
} from "@zen/shared";

const doc = (patch: Partial<WorkDocSource> = {}): WorkDocSource => ({
  id: "l1",
  url: "https://example.feishu.cn/docx/abc",
  label: "需求文档",
  intervalMinutes: 30,
  enabled: true,
  lastScannedAt: null,
  ...patch,
});

describe("旧 sources → docSources 迁移", () => {
  it("旧配置只有 sources：读成 docSources，projectUrl 为 null", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        enabled: true,
        sources: [doc(), doc({ id: "l2", label: "技术设计", intervalMinutes: 120 })],
      }),
      "utf8",
    );

    const settings = readWorkIntegrationSettings();
    expect(settings.docSources).toEqual([
      doc(),
      doc({ id: "l2", label: "技术设计", intervalMinutes: 120 }),
    ]);
    expect(settings.projectUrl).toBeNull();
  });

  it("读了之后写回：旧字段 sources 不再出现，改成 docSources", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({ enabled: true, sources: [doc()] }),
      "utf8",
    );

    writeWorkIntegrationSettings({ intervalMinutes: 45 });

    const saved = JSON.parse(readFileSync(settingsFile(), "utf8")) as Record<string, unknown>;
    expect(saved).not.toHaveProperty("sources");
    expect(saved["docSources"]).toEqual([doc()]);
    expect(saved["projectUrl"]).toBeNull();
    // 再次读取仍一致（迁移是幂等的）
    expect(readWorkIntegrationSettings().docSources).toEqual([doc()]);
  });

  it("新配置已有 docSources 时优先，不再看旧 sources", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        docSources: [doc({ id: "new" })],
        sources: [doc({ id: "old" })],
      }),
      "utf8",
    );
    expect(readWorkIntegrationSettings().docSources.map((item) => item.id)).toEqual(["new"]);
  });

  it("旧配置的非法条目在迁移时同样被丢弃（不把 http 当文档）", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        sources: [doc(), doc({ id: "bad", url: "http://example.com/x" })],
      }),
      "utf8",
    );
    const settings = readWorkIntegrationSettings();
    expect(settings.docSources).toHaveLength(1);
    expect(settings.docSources[0]?.id).toBe("l1");
  });
});

describe("文档来源：URL 校验与上限", () => {
  it("只接受 https 且主机名非空、长度 ≤ 500", () => {
    expect(normalizeWorkLinkUrl("https://example.feishu.cn/docx/abc")).toBe(
      "https://example.feishu.cn/docx/abc",
    );
    for (const bad of [
      "http://example.feishu.cn/docx/abc",
      "ftp://example.com/x",
      "https://",
      "https:///x",
      "example.com/x",
      `https://example.com/${"a".repeat(500)}`,
      "",
      123,
      null,
    ]) {
      expect(normalizeWorkLinkUrl(bad)).toBeNull();
    }
  });

  it("非法条目被丢弃，不落盘", () => {
    const result = sanitizeDocSources([
      doc(),
      doc({ id: "bad-http", url: "http://example.com/x" }),
      doc({ id: "bad-empty", url: "https://" }),
      // 重复 id
      doc(),
      // 非法结构
      null,
      "not-an-object",
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("l1");
  });

  it("间隔按 15 分钟下限收敛；条数上限 10 条", () => {
    const short = sanitizeDocSources([doc({ intervalMinutes: 1 })]);
    expect(short[0]?.intervalMinutes).toBe(15);

    const many = sanitizeDocSources(
      Array.from({ length: MAX_WORK_DOC_SOURCES + 5 }, (_, i) =>
        doc({ id: `l${i}`, url: `https://example.feishu.cn/docx/${i}` }),
      ),
    );
    expect(many).toHaveLength(MAX_WORK_DOC_SOURCES);
  });

  it("保存后能读回：每条各自保留间隔与扫描时间", () => {
    const docSources = [doc(), doc({ id: "l2", label: "任务清单", intervalMinutes: 120 })];
    writeWorkIntegrationSettings({ docSources });
    const settings = readWorkIntegrationSettings();
    expect(settings.docSources).toEqual(docSources);

    // 只更新到期的那条，另一条保持不变
    markDocSourceScanned("l2", 1_700_000_000_000);
    const after = readWorkIntegrationSettings();
    expect(after.docSources.find((item) => item.id === "l2")?.lastScannedAt).toBe(
      1_700_000_000_000,
    );
    expect(after.docSources.find((item) => item.id === "l1")?.lastScannedAt).toBeNull();
    // 不存在的来源静默忽略
    markDocSourceScanned("ghost", 1);
    expect(readWorkIntegrationSettings().docSources).toHaveLength(2);
  });

  it("配置文件里非法的来源又被清理：超过 10 条只留前 10 条", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        docSources: Array.from({ length: MAX_WORK_DOC_SOURCES + 3 }, (_, i) =>
          doc({ id: `l${i}`, url: `https://example.feishu.cn/docx/${i}` }),
        ),
      }),
      "utf8",
    );
    const settings = readWorkIntegrationSettings();
    expect(settings.docSources).toHaveLength(MAX_WORK_DOC_SOURCES);
  });
});

describe("飞书项目地址：单条、与文档地址同规则、不校验域名", () => {
  it("https 且 ≤500 就能存；不要求飞书域名（私有化部署）", () => {
    expect(normalizeWorkProjectUrl("https://meegle.example.com/project/123")).toBe(
      "https://meegle.example.com/project/123",
    );
    expect(normalizeWorkProjectUrl("https://project.feishu.cn/abc/def")).toBe(
      "https://project.feishu.cn/abc/def",
    );
    for (const bad of ["http://meegle.example.com/x", "https://", "not-a-url", `https://x/${"a".repeat(500)}`]) {
      expect(normalizeWorkProjectUrl(bad)).toBeNull();
    }
  });

  it("保存后读回单条；传 null / 空串可清除", () => {
    writeWorkIntegrationSettings({ projectUrl: "https://meegle.example.com/p/1" });
    expect(readWorkIntegrationSettings().projectUrl).toBe("https://meegle.example.com/p/1");

    writeWorkIntegrationSettings({ projectUrl: null });
    expect(readWorkIntegrationSettings().projectUrl).toBeNull();
  });

  it("配置文件里的非法 projectUrl 落回 null（不让脏值参与读取）", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({ enabled: true, projectUrl: "http://meegle.example.com/x" }),
      "utf8",
    );
    const settings = readWorkIntegrationSettings();
    expect(settings.projectUrl).toBeNull();
    expect(settings.enabled).toBe(true);
  });
});

describe("飞书项目空间 projectKey：主字段 + 旧链接迁移", () => {
  it("旧配置只有 projectUrl：读时用 url decode 迁移成 projectKey，且不落盘", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({ projectUrl: "https://project.feishu.cn/ips_project/issue/detail/1" }),
      "utf8",
    );
    setProjectKeyResolver((url) => (url.includes("ips_project") ? "ips_project" : null));

    const settings = readWorkIntegrationSettings();
    expect(settings.projectKey).toBe("ips_project");
    expect(settings.projectName).toBeNull();
    // 迁移只发生在读取路径：文件里仍然是旧字段，等用户下次保存才落新字段
    const onDisk = JSON.parse(readFileSync(settingsFile(), "utf8")) as Record<string, unknown>;
    expect(onDisk["projectUrl"]).toBe("https://project.feishu.cn/ips_project/issue/detail/1");
    expect(onDisk).not.toHaveProperty("projectKey");
  });

  it("迁移失败：projectKey 落 null，旧链接保留（界面继续按「未接通」提示）", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({ projectUrl: "https://meegle.example.com/p/1" }),
      "utf8",
    );
    setProjectKeyResolver(() => null);

    const settings = readWorkIntegrationSettings();
    expect(settings.projectKey).toBeNull();
    expect(settings.projectUrl).toBe("https://meegle.example.com/p/1");
  });

  it("保存 projectKey：清掉旧链接，只写新字段", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({ projectUrl: "https://project.feishu.cn/ips_project/x" }),
      "utf8",
    );
    writeWorkIntegrationSettings({ projectKey: "ips_project", projectName: "IPS 项目" });

    const onDisk = JSON.parse(readFileSync(settingsFile(), "utf8")) as Record<string, unknown>;
    expect(onDisk["projectKey"]).toBe("ips_project");
    expect(onDisk["projectName"]).toBe("IPS 项目");
    // 旧字段不再保留，避免「清空后又被旧链接迁回」
    expect(onDisk["projectUrl"]).toBeNull();
    expect(readWorkIntegrationSettings().projectKey).toBe("ips_project");
  });

  it("清空 projectKey：projectName 与旧链接一起清掉", () => {
    writeWorkIntegrationSettings({ projectKey: "ips_project", projectName: "IPS" });
    writeWorkIntegrationSettings({ projectKey: null });

    const settings = readWorkIntegrationSettings();
    expect(settings.projectKey).toBeNull();
    expect(settings.projectName).toBeNull();
    expect(settings.projectUrl).toBeNull();
  });

  it("非法 projectKey / projectName 落回 null（脏值不参与读取）", () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({ projectKey: "has space", projectName: 5 }),
      "utf8",
    );
    const settings = readWorkIntegrationSettings();
    expect(settings.projectKey).toBeNull();
    expect(settings.projectName).toBeNull();
  });

  it("project_key（24 位十六进制）也能存：两种标识都合法", () => {
    writeWorkIntegrationSettings({ projectKey: "6a7324814b79b6249de89f09" });
    expect(readWorkIntegrationSettings().projectKey).toBe("6a7324814b79b6249de89f09");
  });
});
