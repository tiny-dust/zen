/**
 * 手机端飞书写操作端到端：真实 store + 真实记忆存储 + 真实目录 token 注册表，
 * 只打桩网络连接与桌面无关依赖（模型/任务/会话）。
 *
 * 覆盖：完成待确认任务（负责人不变）、分类纠正、删除幂等与墓碑、记忆增删改、
 * 目录 token 的三道门禁（未登记 / 越界 / 符号链接逃逸）以及响应体不含绝对路径。
 */
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RemoteDeps, RemoteCatalog } from "./bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as Database.Database | null, root: "" as string }));

vi.mock("../model-db-connection", () => ({ getDb: () => state.db }));
// 设置文件落在 ~/.zen：这里只提供「当前授权目录」这一项，其余保持默认值
vi.mock("../work-integration/settings", () => ({
  readWorkIntegrationSettings: () => ({
    enabled: false,
    intervalMinutes: 60,
    autoAdvance: false,
    workspacePath: state.root || null,
    maxItemsPerRun: 30,
    lookbackMinutes: 1440,
    accessDayPolicy: "all",
    sources: [],
  }),
  writeWorkIntegrationSettings: () => ({}),
  markLinkSourceScanned: () => undefined,
}));

import { RemoteBridge } from "./bridge";
import { dirTokenOf } from "../work-integration/dir-tokens";
import { saveMemory } from "../work-integration/memory";
import { readRemoteWorkMemory, saveRemoteWorkMemory, removeRemoteWorkMemory } from "../work-integration/remote-memory";
import {
  deleteItem,
  ensureWorkIntegrationTables,
  getItem,
  listItems,
  resetWorkIntegrationTablesForTest,
  setItemKind,
  updateItem,
  upsertItem,
} from "../work-integration/store";
import type { WorkItemDraft } from "../work-integration/extract";

class FakeSocket extends EventTarget {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  send(value: string) { this.sent.push(JSON.parse(value) as Record<string, unknown>); }
  message(value: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
}

const catalog: RemoteCatalog = { models: [], skills: [], tools: [] };

/** 待确认（负责人不在本人名下）的收集项 */
const pendingDraft: WorkItemDraft = {
  title: "补齐登录模块单测", goal: "为登录模块补充单元测试",
  ownerSelf: false, ownerName: "张三", dueAt: null, projectHint: "zen-web",
  sourceIndexes: [0], kind: "code", intentClear: true,
};

describe("手机端飞书写操作（真实 store / memory）", () => {
  let dir = "";
  let bridgeFile = "";
  let bridge: RemoteBridge;
  let socket: FakeSocket;
  let owner: string | null;
  let rootPath = "";
  let outsidePath = "";

  const drafts: Record<string, WorkItemDraft> = {
    pending: pendingDraft,
    todo: { ...pendingDraft, title: "整理接口文档", ownerSelf: true, kind: "daily", intentClear: true },
  };

  function seed(key: keyof typeof drafts): string {
    return upsertItem({ ownerOpenId: "ou_self", draft: drafts[key]!, selfName: "张三", sources: [] }).itemId;
  }

  function deps(file: string): RemoteDeps {
    return {
      file,
      broadcast: vi.fn(),
      listGroups: () => [],
      getSession: () => undefined,
      createSession: () => { throw new Error("unused"); },
      isBusy: () => false,
      resolveAsk: () => false,
      continueChat: () => ({ ok: false, reason: "missing" }),
      listCatalog: async () => catalog,
      setSessionModel: () => undefined,
      listTasks: () => ({ tasks: [], queue: {} }),
      getTaskDetail: () => null,
      getTaskPlanState: () => null,
      runTaskNow: () => ({ ok: false }),
      acceptTask: () => null,
      archiveSession: () => undefined,
      contextWindowTokens: async () => null,
      // owner 只取桌面登录态；手机传的任何身份字段都不读
      readWorkOwner: async () => owner,
      listWorkItemPage: (ownerOpenId) => ({ ok: true, items: listItems({ ownerOpenId }), nextCursor: null }),
      getWorkItem: getItem,
      workAutoAdvance: () => ({ autoAdvance: false, hasWorkspace: Boolean(state.root), collecting: false,
        lastRun: null, dayPolicyNote: null }),
      workSessionRunState: () => null,
      // 与 index.ts 的注入一致：完成走 updateItem 状态机，其余复用桌面 store / 记忆实现
      completeWorkItem: (ownerOpenId, id) => Boolean(updateItem(ownerOpenId, id, { status: "done" })),
      setWorkItemKind: (ownerOpenId, id, kind) => Boolean(setItemKind(ownerOpenId, id, kind)),
      deleteWorkItem: deleteItem,
      listWorkMemory: readRemoteWorkMemory,
      saveWorkMemory: saveRemoteWorkMemory,
      removeWorkMemory: removeRemoteWorkMemory,
      connect: () => {
        socket = new FakeSocket();
        return socket as unknown as WebSocket;
      },
    };
  }

  async function request(frame: Record<string, unknown>): Promise<Record<string, unknown>> {
    socket.message({ type: "request", ...frame });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: frame.id }));
    return socket.sent.at(-1)!;
  }

  beforeEach(async () => {
    state.db = new Database(":memory:");
    resetWorkIntegrationTablesForTest();
    ensureWorkIntegrationTables();
    dir = mkdtempSync(join(tmpdir(), "zen-work-write-"));
    rootPath = join(dir, "root");
    outsidePath = join(dir, "outside");
    mkdirSync(join(rootPath, "zen-web", "app"), { recursive: true });
    mkdirSync(outsidePath, { recursive: true });
    // 根目录下的符号链接指向根外目录：枚举不会收录，token 解析也必须拒绝
    symlinkSync(outsidePath, join(rootPath, "escape"));
    state.root = rootPath;
    owner = "ou_self";
    bridgeFile = join(dir, "remote-device.json");
    bridge = new RemoteBridge(deps(bridgeFile));
    await bridge.start();
    await bridge.setConfig({ enabled: true, relayUrl: "wss://example.test", deviceName: "My Mac" });
    await bridge.setAccess("operate");
    const created = (bridge as unknown as { socket: FakeSocket }).socket;
    created.open();
    created.message({ type: "ready" });
    socket = created;
  });

  afterEach(() => {
    bridge.shutdown();
    state.db?.close();
    state.db = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it("完成待确认任务：状态变 done，负责人字段不变", async () => {
    const id = seed("pending");
    expect(getItem("ou_self", id)).toMatchObject({ status: "pending_confirm", ownerName: "张三" });

    const frame = await request({ id: "done", action: "work.items.complete", itemId: id });
    expect(frame).toEqual({ type: "response", id: "done", ok: true, data: { ok: true, status: "done" } });
    // 人工确认完成不等于认领任务：只改状态
    expect(getItem("ou_self", id)).toMatchObject({ status: "done", ownerName: "张三", kind: "code" });

    // 重复完成幂等；他人任务的 id 同一回执
    expect(await request({ id: "again", action: "work.items.complete", itemId: id }))
      .toMatchObject({ ok: true, data: { ok: true, status: "done" } });
    expect(await request({ id: "other", action: "work.items.complete", itemId: "ghost" }))
      .toEqual({ type: "response", id: "other", ok: false, error: "work_item_unavailable" });
  });

  it("纠正分类：非法枚举拒绝且不改库，合法值只改 kind 不动状态", async () => {
    const id = seed("todo");
    for (const kind of ["other", "", null, 1]) {
      expect(await request({ id: "bad", action: "work.items.set-kind", itemId: id, kind }))
        .toEqual({ type: "response", id: "bad", ok: false, error: "invalid request" });
    }
    expect(getItem("ou_self", id)).toMatchObject({ kind: "daily", status: "todo" });

    expect(await request({ id: "kind", action: "work.items.set-kind", itemId: id, kind: "code" }))
      .toEqual({ type: "response", id: "kind", ok: true, data: { ok: true } });
    expect(getItem("ou_self", id)).toMatchObject({ kind: "code", status: "todo" });
    // 他人任务改不了
    owner = "ou_other";
    expect(await request({ id: "foreign", action: "work.items.set-kind", itemId: id, kind: "daily" }))
      .toEqual({ type: "response", id: "foreign", ok: false, error: "work_item_unavailable" });
  });

  it("删除：幂等 + 墓碑生效，再次收集同一条不复活", async () => {
    const id = seed("pending");
    expect(await request({ id: "d1", action: "work.items.delete", itemId: id }))
      .toEqual({ type: "response", id: "d1", ok: true, data: { ok: true } });
    expect(await request({ id: "d2", action: "work.items.delete", itemId: id }))
      .toEqual({ type: "response", id: "d2", ok: true, data: { ok: true } });
    expect(getItem("ou_self", id)).toBeNull();
    expect(listItems({ ownerOpenId: "ou_self" })).toHaveLength(0);

    // 下一次收集命中同一条飞书消息：墓碑挡下，不新建也不复活
    const again = upsertItem({ ownerOpenId: "ou_self", draft: pendingDraft, selfName: "张三", sources: [] });
    expect(again).toMatchObject({ created: false, skippedDeleted: true, itemId: id });
    expect(listItems({ ownerOpenId: "ou_self" })).toHaveLength(0);

    // 他人任务的 id 不作为「删除成功」回报
    expect(await request({ id: "d3", action: "work.items.delete", itemId: "ghost" }))
      .toEqual({ type: "response", id: "d3", ok: false, error: "work_item_unavailable" });
  });

  it("记忆：token 保存后可读回 dirToken/dirLabel，响应体不含任何绝对路径", async () => {
    const list = await request({ id: "tree", action: "work.memory.list" });
    expect(list.ok).toBe(true);
    type Node = { token: string; label: string; children?: Node[] };
    const tree = (list.data as { roots: Node[] }).roots;
    // 根节点 label 为空，子节点只带相对片段
    expect(tree).toHaveLength(1);
    expect(tree[0]!.label).toBe("");
    // 符号链接目录不进枚举（它指向根外，不能成为可选项）
    expect(tree[0]!.children!.map((child) => child.label)).toEqual(["zen-web"]);
    const zen = tree[0]!.children!.find((child) => child.label === "zen-web")!;
    // 二级子目录的标签是完整相对片段，仍不含用户名/盘符
    expect(zen.children!.map((child) => child.label)).toEqual(["zen-web/app"]);

    const saved = await request({ id: "save", action: "work.memory.save", projectName: "zen-web",
      aliases: ["Vela", "vela"], currentVersion: "dev/0.6.2", dirToken: zen.token });
    expect(saved).toMatchObject({ ok: true, data: { ok: true, entry: {
      projectName: "zen-web", aliases: ["Vela"], currentVersion: "dev/0.6.2", enabled: true,
      dirToken: zen.token, dirLabel: "zen-web",
    } } });

    const after = await request({ id: "list2", action: "work.memory.list" });
    const entries = (after.data as { entries: Array<{ dirToken: string | null; dirLabel: string | null }> }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.dirToken).toBe(zen.token);
    expect(entries[0]!.dirLabel).toBe("zen-web");

    // 出站帧里不能出现绝对路径、用户名或盘符
    const wire = JSON.stringify(socket.sent);
    expect(wire).not.toContain("/Users/");
    expect(wire).not.toContain(rootPath);
    expect(wire).not.toContain(dir);
    expect(wire).not.toMatch(/[A-Za-z]:[\\/]/);

    // 按 memoryId 更新同一条：目录换成二级子目录，标签跟着变
    const memoryId = (entries[0] as unknown as { id: string }).id;
    const updated = await request({ id: "update", action: "work.memory.save", memoryId,
      projectName: "zen-web", dirToken: zen.children![0]!.token });
    expect(updated).toMatchObject({ ok: true, data: { ok: true, entry: { dirLabel: "zen-web/app" } } });

    // 删除：自己的条目 ok:true，未知 id ok:false（幂等语义在桌面侧）
    expect(await request({ id: "rm", action: "work.memory.remove", memoryId }))
      .toEqual({ type: "response", id: "rm", ok: true, data: { ok: true } });
    expect(await request({ id: "rm2", action: "work.memory.remove", memoryId }))
      .toEqual({ type: "response", id: "rm2", ok: true, data: { ok: false } });
    expect(readRemoteWorkMemory("ou_self").entries).toHaveLength(0);
  });

  it("记忆：绝对路径按非法请求拒绝，未登记 / 越界 / 符号链接 token 一律 dir_not_allowed", async () => {
    for (const dirToken of ["/Users/reynold/proj", rootPath, "C:\\proj", "~/proj"]) {
      expect(await request({ id: "abs", action: "work.memory.save", projectName: "x", dirToken }))
        .toEqual({ type: "response", id: "abs", ok: false, error: "invalid request" });
    }

    // 形态合法但从未下发：未登记 token
    expect(await request({ id: "unknown", action: "work.memory.save", projectName: "x",
      dirToken: dirTokenOf(outsidePath) }))
      .toEqual({ type: "response", id: "unknown", ok: true, data: { ok: false, error: "dir_not_allowed" } });

    // 符号链接逃逸：桌面记忆里可能存在这类路径，但手机侧不能借它落库
    saveMemory("ou_self", { projectName: "逃逸", workspacePath: join(rootPath, "escape") });
    const escapeToken = dirTokenOf(join(rootPath, "escape"));
    expect(await request({ id: "escape", action: "work.memory.save", projectName: "x", dirToken: escapeToken }))
      .toEqual({ type: "response", id: "escape", ok: true, data: { ok: false, error: "dir_not_allowed" } });

    // 换授权根目录后，旧 token 失效（不扩大授权范围）
    state.root = outsidePath;
    const stale = readRemoteWorkMemory("ou_self");
    expect(stale.roots.map((node) => node.token)).toEqual([dirTokenOf(outsidePath)]);
    expect(await request({ id: "stale", action: "work.memory.save", projectName: "x",
      dirToken: dirTokenOf(join(rootPath, "zen-web")) }))
      .toEqual({ type: "response", id: "stale", ok: true, data: { ok: false, error: "dir_not_allowed" } });
    // 旧记忆的目录已不在授权范围内：不再下发 token，手机端只能另选
    expect(stale.entries.every((entry) => entry.dirToken === null && entry.dirLabel === null)).toBe(true);
    expect(JSON.stringify(stale)).not.toContain(rootPath);
  });

  it("记忆按飞书账号隔离：换号后看不到别人的条目", async () => {
    const zenToken = readRemoteWorkMemory("ou_self").roots[0]!.children!.find((c) => c.label === "zen-web")!.token;
    expect(saveRemoteWorkMemory("ou_self", { projectName: "zen-web", dirToken: zenToken }).ok).toBe(true);

    owner = "ou_other";
    expect((await request({ id: "other-list", action: "work.memory.list" })).data)
      .toMatchObject({ entries: [] });
    expect(await request({ id: "other-rm", action: "work.memory.remove", memoryId: "m1" }))
      .toEqual({ type: "response", id: "other-rm", ok: true, data: { ok: false } });
  });

  it("上游停推（真实 store）：列表与详情都带状态名，原因码归一为 upstream_inactive", async () => {
    const id = seed("todo");
    // 上游快照由采集侧写入：这里直接落列，模拟工单复查到「已结束」
    state.db!.prepare("UPDATE wi_items SET upstream_status = ?, upstream_active = 0 WHERE id = ?")
      .run("已结束", id);
    expect(updateItem("ou_self", id, { status: "advancing", blockedReason: "upstream_inactive:已结束" }))
      .toMatchObject({ status: "advancing" });

    const list = await request({ id: "up-list", action: "work.items.list" });
    expect(list).toMatchObject({ ok: true, data: {
      items: [{ id, upstreamStatus: "已结束", upstreamActive: false }],
    } });

    const detail = await request({ id: "up-detail", action: "work.items.get", itemId: id });
    expect(detail).toMatchObject({ ok: true, data: {
      item: { status: "advancing", blockedReason: "upstream_inactive",
        upstreamStatus: "已结束", upstreamActive: false },
    } });
    // 上游结束不等于本地完成：状态仍是推进中，也没有被执行失败
    expect(JSON.stringify(detail)).not.toContain("upstream_inactive:已结束");
    expect(JSON.stringify(detail)).not.toContain("run_failed");
  });
});
