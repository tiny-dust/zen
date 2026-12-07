import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ root: "" }));

vi.mock("../zen-dir", () => ({ zenRoot: () => state.root }));

import { DEFAULT_WORK_INTEGRATION_SETTINGS } from "@zen/shared";

import { readWorkIntegrationSettings, writeWorkIntegrationSettings } from "./settings";

const settingsFile = () => join(state.root, "work-integration.json");

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), "zen-wi-settings-"));
});

afterEach(() => {
  rmSync(state.root, { recursive: true, force: true });
});

describe("work-integration 设置读写", () => {
  it("旧 JSON 不存在：返回默认值，且不含已废弃字段", () => {
    const settings = readWorkIntegrationSettings();
    expect(settings).toEqual(DEFAULT_WORK_INTEGRATION_SETTINGS);
    expect(Object.keys(settings).sort()).toEqual([
      "accessDayPolicy",
      "autoAdvance",
      "enabled",
      "intervalMinutes",
      "lookbackMinutes",
      "maxItemsPerRun",
      "workspacePath",
    ]);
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
