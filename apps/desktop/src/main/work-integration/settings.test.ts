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
      "autoAdvance",
      "enabled",
      "intervalMinutes",
      "lookbackMinutes",
      "maxItemsPerRun",
      "workspacePath",
    ]);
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
