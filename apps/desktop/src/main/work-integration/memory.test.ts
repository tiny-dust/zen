import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_WORK_MEMORY_ENTRIES } from "@vela/shared";

const state = vi.hoisted(() => ({ db: null as Database.Database | null }));

vi.mock("../model-db-connection", () => ({ getDb: () => state.db }));

import {
  isWithinRoot,
  listMemory,
  matchProjectMemory,
  removeMemory,
  resetWorkMemoryTableForTest,
  saveMemory,
} from "./memory";

let root = "";
let projectA = "";
let projectB = "";

beforeEach(() => {
  state.db = new Database(":memory:");
  resetWorkMemoryTableForTest();
  root = mkdtempSync(join(tmpdir(), "zen-wi-mem-"));
  projectA = mkdtempSync(join(root, "a-"));
  projectB = mkdtempSync(join(root, "b-"));
});

afterEach(() => {
  state.db?.close();
  state.db = null;
  rmSync(root, { recursive: true, force: true });
});

describe("记忆：存储校验", () => {
  it("目录不存在 → invalid_path，且不落库", () => {
    const result = saveMemory("ou_a", {
      projectName: "不存在的项目",
      workspacePath: join(root, "nope"),
    });
    expect(result).toEqual({ ok: false, error: "invalid_path" });
    expect(listMemory("ou_a")).toEqual([]);
  });

  it("项目名为空 / 缺目录 → invalid_input", () => {
    expect(saveMemory("ou_a", { projectName: "  ", workspacePath: projectA })).toEqual({
      ok: false,
      error: "invalid_input",
    });
    expect(saveMemory("ou_a", { projectName: "项目", workspacePath: "" })).toEqual({
      ok: false,
      error: "invalid_input",
    });
  });

  it("保存成功：别名去重、版本与启用状态可读回", () => {
    const result = saveMemory("ou_a", {
      projectName: "Aptiv BI 大屏",
      aliases: ["Aptiv BI", "aptiv bi", "  ", "大屏"],
      workspacePath: projectA,
      currentVersion: "dev/2.16.0",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entry.projectName).toBe("Aptiv BI 大屏");
    expect(result.entry.aliases).toEqual(["Aptiv BI", "大屏"]);
    expect(result.entry.currentVersion).toBe("dev/2.16.0");
    expect(result.entry.enabled).toBe(true);
    expect(listMemory("ou_a")).toHaveLength(1);
  });

  it("按 id 更新；他人条目 / 不存在的 id 一律拒绝", () => {
    const created = saveMemory("ou_a", { projectName: "项目", workspacePath: projectA });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const updated = saveMemory("ou_a", {
      id: created.entry.id,
      projectName: "项目（改）",
      workspacePath: projectB,
      enabled: false,
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.entry.projectName).toBe("项目（改）");
    expect(updated.entry.workspacePath).toBe(projectB);
    expect(updated.entry.enabled).toBe(false);

    expect(
      saveMemory("ou_b", { id: created.entry.id, projectName: "偷改", workspacePath: projectA }),
    ).toEqual({ ok: false, error: "invalid_input" });
  });

  it("按账号隔离：A 存的不对 B 可见，B 也删不掉", () => {
    const created = saveMemory("ou_a", { projectName: "项目", workspacePath: projectA });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(listMemory("ou_a")).toHaveLength(1);
    expect(listMemory("ou_b")).toEqual([]);
    expect(removeMemory("ou_b", created.entry.id)).toBe(false);
    expect(removeMemory("ou_a", created.entry.id)).toBe(true);
    expect(listMemory("ou_a")).toEqual([]);
  });

  it("条数上限按账号计算", () => {
    for (let i = 0; i < MAX_WORK_MEMORY_ENTRIES; i += 1) {
      const result = saveMemory("ou_a", { projectName: `项目 ${i}`, workspacePath: projectA });
      expect(result.ok).toBe(true);
    }
    expect(saveMemory("ou_a", { projectName: "溢出", workspacePath: projectA })).toEqual({
      ok: false,
      error: "limit",
    });
    // 另一个账号不受影响
    expect(saveMemory("ou_b", { projectName: "另一个账号", workspacePath: projectA }).ok).toBe(true);
  });
});

describe("记忆：项目匹配", () => {
  it("项目名 / 别名命中（忽略大小写、空格与标点）", () => {
    const created = saveMemory("ou_a", {
      projectName: "Aptiv BI 大屏",
      aliases: ["aptiv-bi"],
      workspacePath: projectA,
    });
    expect(created.ok).toBe(true);
    const entries = listMemory("ou_a");

    expect(matchProjectMemory(entries, "aptiv bi 大屏").kind).toBe("unique");
    expect(matchProjectMemory(entries, "APTIV-BI。").kind).toBe("unique");
    expect(matchProjectMemory(entries, "别的项目")).toEqual({ kind: "none" });
    expect(matchProjectMemory(entries, null)).toEqual({ kind: "none" });
  });

  it("多条同时命中 → ambiguous（不猜）", () => {
    saveMemory("ou_a", { projectName: "同名", workspacePath: projectA });
    saveMemory("ou_a", { projectName: "另一个", aliases: ["同名"], workspacePath: projectB });

    const match = matchProjectMemory(listMemory("ou_a"), "同名");
    expect(match.kind).toBe("ambiguous");
    if (match.kind !== "ambiguous") return;
    expect(match.entries).toHaveLength(2);
  });

  it("停用的条目不参与匹配", () => {
    const created = saveMemory("ou_a", {
      projectName: "停用项目",
      workspacePath: projectA,
      enabled: false,
    });
    expect(created.ok).toBe(true);
    expect(matchProjectMemory(listMemory("ou_a"), "停用项目")).toEqual({ kind: "none" });
  });
});

describe("记忆：目录越权校验", () => {
  it("相等 / 子目录在授权范围内，兄弟目录与父目录不在", () => {
    expect(isWithinRoot(root, root)).toBe(true);
    expect(isWithinRoot(projectA, root)).toBe(true);
    // `..` 逃逸
    expect(isWithinRoot(join(projectA, "..", ".."), root)).toBe(false);
    expect(isWithinRoot(root, projectA)).toBe(false);
    expect(isWithinRoot(projectA, projectB)).toBe(false);
    expect(isWithinRoot(projectA, null)).toBe(false);
  });
});
