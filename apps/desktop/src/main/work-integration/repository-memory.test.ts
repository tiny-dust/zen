import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  root: null as string | null,
}));

vi.mock("../model-db-connection", () => ({ getDb: () => state.db }));
vi.mock("./settings", () => ({
  readWorkIntegrationSettings: () => ({ workspacePath: state.root }),
}));

import { ensureWorkMemoryTable, saveMemory } from "./memory";
import {
  linkItemWorkspace,
  listRepositoryMemory,
  refreshRepositoryMemory,
  resetRepositoryMemoryForTest,
  updateRepositoryMemory,
} from "./repository-memory";
import {
  ensureWorkIntegrationTables,
  ingestProjectWorkItem,
  resetWorkIntegrationTablesForTest,
  updateItem,
} from "./store";

const OWNER = "ou_self";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
}

function makeRepo(path: string, tag?: string): void {
  mkdirSync(path, { recursive: true });
  git(path, ["init", "-q"]);
  writeFileSync(join(path, "README.md"), "hello\n");
  git(path, ["add", "."]);
  git(path, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
  if (tag) git(path, ["tag", tag]);
}

function itemOf(key: string) {
  return ingestProjectWorkItem({
    ownerOpenId: OWNER,
    key: `proj_a|story|${key}`,
    title: `工单 ${key}`,
    projectKind: "requirement",
    projectTypeName: "需求",
    owners: [{ key: "u1", name: "Reynold" }],
    ownerSelf: true,
    status: "进行中",
    active: true,
    version: "S-2.16",
    planVersion: "S-2.16",
    planDates: [{ label: "计划结束", at: new Date(2026, 11, 10).getTime(), source: "schedule_end" }],
    planStartAt: new Date(2026, 11, 10).getTime(),
    planEndAt: new Date(2026, 11, 10).getTime(),
    dueAt: new Date(2026, 11, 10).getTime(),
    dateSource: "schedule",
    updatedAt: Date.now(),
    projectName: "IPS",
    url: "https://project.feishu.cn/proj_a/story/detail/1",
    sourceName: `飞书项目·需求·工单 ${key}`,
    excerpt: "状态：进行中",
    now: Date.now(),
  });
}

let tmpRoot = "";

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "vela-repo-memory-"));
  state.db = new Database(":memory:");
  state.root = tmpRoot;
  resetWorkIntegrationTablesForTest();
  resetRepositoryMemoryForTest();
  ensureWorkIntegrationTables();
  ensureWorkMemoryTable();
});

afterEach(() => {
  state.db?.close();
  state.db = null;
  state.root = null;
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("自动仓库记忆", () => {
  it("扫描授权工作根：记录分支/HEAD/精确标签/最近提交，不越出授权根", async () => {
    makeRepo(join(tmpRoot, "ats-bi"), "v2.16.0");
    makeRepo(join(tmpRoot, "other"));

    const memory = await refreshRepositoryMemory(OWNER);
    expect(memory.scan.state).toBe("complete");
    expect(memory.repositories.map((repo) => repo.relativePath).sort()).toEqual(["ats-bi", "other"]);
    const ats = memory.repositories.find((repo) => repo.relativePath === "ats-bi")!;
    expect(ats.branch).toBeTruthy();
    expect(ats.head).toMatch(/^[0-9a-f]{7,}$/);
    expect(ats.tag).toBe("v2.16.0");
    expect(ats.lastCommitAt).toBeTypeOf("number");
    expect(ats.available).toBe(true);
  });

  it("工单明确选择目录 → 自动关联对应仓库，并实时展示工单版本与排期", async () => {
    const repoPath = join(tmpRoot, "ats-bi");
    makeRepo(repoPath, "v2.16.0");
    await refreshRepositoryMemory(OWNER);
    const { itemId } = itemOf("1");
    updateItem(OWNER, itemId, { workspacePath: join(repoPath, "src") });
    linkItemWorkspace(OWNER, itemId, join(repoPath, "src"));

    const memory = listRepositoryMemory(OWNER);
    const ats = memory.repositories.find((repo) => repo.relativePath === "ats-bi")!;
    const link = memory.links.find((entry) => entry.itemId === itemId);
    expect(link).toMatchObject({
      repositoryId: ats.id,
      basis: "workspace",
      enabled: true,
      planVersion: "S-2.16",
    });
    expect(link?.planEndAt).toBe(new Date(2026, 11, 10).getTime());
  });

  it("已启用手工项目记忆唯一命中 → 自动关联；停用后不再新增", async () => {
    const repoPath = join(tmpRoot, "ats-bi");
    makeRepo(repoPath);
    await refreshRepositoryMemory(OWNER);
    const saved = saveMemory(OWNER, {
      projectName: "ats-bi",
      aliases: ["bi"],
      workspacePath: repoPath,
      currentVersion: "feature/2.16",
      enabled: true,
    });
    expect(saved.ok).toBe(true);

    const { itemId } = itemOf("2");
    // 新收集时 projectHint 来自飞书空间名，这里用与项目记忆命中后刷新验证
    state.db!.prepare("UPDATE wi_items SET project_hint = ? WHERE id = ?").run("ats-bi", itemId);
    const memory = await refreshRepositoryMemory(OWNER);
    expect(memory.links.find((entry) => entry.itemId === itemId)?.basis).toBe("memory");

    // 停用记忆后再刷新，不会为新的工单新增自动关联
    if (saved.ok) {
      state.db!.prepare("UPDATE wi_memory SET enabled = 0 WHERE id = ?").run(saved.entry.id);
    }
    const { itemId: otherItem } = itemOf("3");
    state.db!.prepare("UPDATE wi_items SET project_hint = ? WHERE id = ?").run("ats-bi", otherItem);
    const after = await refreshRepositoryMemory(OWNER);
    expect(after.links.some((entry) => entry.itemId === otherItem)).toBe(false);
  });

  it("忽略仓库后不再自动关联；取消关联不会被下次扫描重新打开", async () => {
    const repoPath = join(tmpRoot, "ats-bi");
    makeRepo(repoPath);
    await refreshRepositoryMemory(OWNER);
    const repoId = listRepositoryMemory(OWNER).repositories[0]!.id;

    expect(updateRepositoryMemory(OWNER, { repositoryId: repoId, ignored: true })).toBe(true);
    const { itemId } = itemOf("4");
    updateItem(OWNER, itemId, { workspacePath: repoPath });
    await refreshRepositoryMemory(OWNER);
    expect(listRepositoryMemory(OWNER).links.some((entry) => entry.itemId === itemId)).toBe(false);

    // 恢复后自动关联，再手动取消关联；下次扫描仍保持取消
    updateRepositoryMemory(OWNER, { repositoryId: repoId, ignored: false });
    await refreshRepositoryMemory(OWNER);
    expect(listRepositoryMemory(OWNER).links.find((entry) => entry.itemId === itemId)?.enabled).toBe(true);
    expect(updateRepositoryMemory(OWNER, { repositoryId: repoId, itemId, linked: false })).toBe(true);
    await refreshRepositoryMemory(OWNER);
    expect(listRepositoryMemory(OWNER).links.find((entry) => entry.itemId === itemId)?.enabled).toBe(false);

    // 手动关联可恢复
    expect(updateRepositoryMemory(OWNER, { repositoryId: repoId, itemId, linked: true })).toBe(true);
    const restored = listRepositoryMemory(OWNER).links.find((entry) => entry.itemId === itemId);
    expect(restored).toMatchObject({ enabled: true, basis: "manual" });
  });

  it("授权根失效时记录 failed 并保留旧仓库事实，不把未出现仓库当已移除", async () => {
    makeRepo(join(tmpRoot, "ats-bi"));
    await refreshRepositoryMemory(OWNER);
    expect(listRepositoryMemory(OWNER).repositories).toHaveLength(1);

    state.root = join(tmpRoot, "missing-dir");
    const failed = await refreshRepositoryMemory(OWNER);
    expect(failed.scan.state).toBe("failed");
    expect(failed.repositories).toHaveLength(1);
    expect(failed.repositories[0]!.available).toBe(true);
  });
});
