import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ root: "" }));

vi.mock("../zen-dir", () => ({ zenRoot: () => state.root }));

import {
  DEFAULT_WORK_IGNORE_SOURCES,
  ignoreMatchKeyOf,
  MAX_WORK_IGNORE_SOURCES,
  WORK_IGNORE_SOURCE_MAX_CHARS,
} from "@vela/shared";

import { readWorkIntegrationSettings, writeWorkIntegrationSettings } from "./settings";

const settingsFile = () => join(state.root, "work-integration.json");

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), "zen-wi-ignore-"));
});

afterEach(() => {
  rmSync(state.root, { recursive: true, force: true });
});

describe("忽略项设置（白名单读写）", () => {
  it("默认忽略 Zen Cli / Reynold Agent / 假勤", () => {
    const settings = readWorkIntegrationSettings();
    expect(settings.ignoreSources).toEqual([...DEFAULT_WORK_IGNORE_SOURCES]);
    expect(settings.ignoreSources).toEqual(["Zen Cli", "Reynold Agent", "假勤"]);
  });

  it("保存时按白名单校验：非字符串、空串、超长条目丢弃，并去重", () => {
    const next = writeWorkIntegrationSettings({
      ignoreSources: [
        "  Zen Cli  ",
        "",
        "   ",
        "zen cli",
        123 as unknown as string,
        "假勤",
        "x".repeat(WORK_IGNORE_SOURCE_MAX_CHARS + 1),
      ],
    });
    // 大小写/空格不同算同一条，保留首次写法
    expect(next.ignoreSources).toEqual(["Zen Cli", "假勤"]);
    expect(readWorkIntegrationSettings().ignoreSources).toEqual(["Zen Cli", "假勤"]);
  });

  it("空数组是合法值（用户把忽略项全删掉）", () => {
    writeWorkIntegrationSettings({ ignoreSources: [] });
    expect(readWorkIntegrationSettings().ignoreSources).toEqual([]);
  });

  it("条数上限 40", () => {
    const many = Array.from({ length: MAX_WORK_IGNORE_SOURCES + 5 }, (_, index) => `机器人${index}`);
    const next = writeWorkIntegrationSettings({ ignoreSources: many });
    expect(next.ignoreSources).toHaveLength(MAX_WORK_IGNORE_SOURCES);
  });

  it("配置文件里是脏值（非数组）时回落到默认三项，不静默关掉忽略", () => {
    writeFileSync(settingsFile(), JSON.stringify({ ignoreSources: "Zen Cli" }), "utf8");
    expect(readWorkIntegrationSettings().ignoreSources).toEqual([...DEFAULT_WORK_IGNORE_SOURCES]);
  });

  it("匹配键：大小写与空白折叠", () => {
    expect(ignoreMatchKeyOf("  Zen  Cli ")).toBe("zencli");
    expect(ignoreMatchKeyOf("假　勤")).toBe("假勤");
  });
});
