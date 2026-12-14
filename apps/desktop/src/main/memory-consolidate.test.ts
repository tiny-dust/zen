// 记忆整固契约：
// 1. 预览（consolidateMemory）只算 diff 不落盘——模型失败 / JSON 解析失败 / 模型清空全部条目
//    都返回 {ok:false, error}，绝不修改原始 JSON 文件；
// 2. 应用（applyMemoryConsolidation）原子写回（临时文件 + rename），device 域只替换 notes；
// 3. IPC 边界（memory:consolidate-preview / memory:apply）非法参数不落盘。
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  dir: "",
  completeOnce: vi.fn(),
  listProviders: vi.fn(),
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      state.handlers.set(channel, fn);
    },
  },
}));

vi.mock("./zen-dir", () => ({
  zenMemoryDir: () => state.dir,
}));

vi.mock("./model-api", () => ({
  completeOnce: state.completeOnce,
}));

vi.mock("./model-db", () => ({
  listProviders: state.listProviders,
}));

import { appendMemoryNote, applyMemoryConsolidation, collectDeviceMemory, consolidateMemory,
  readMemorySnapshot, removeMemoryNote } from "./memory";
import { registerMemoryIpc } from "./memory-ipc";

type Note = { id: string; text: string; createdAt: number };

function writeUserNotes(notes: Note[]): void {
  writeFileSync(join(state.dir, "user.json"), JSON.stringify({ notes }, null, 2), "utf8");
}

function readUserNotes(): Note[] {
  return (JSON.parse(readFileSync(join(state.dir, "user.json"), "utf8")) as { notes: Note[] }).notes;
}

const NOTES: Note[] = [
  { id: "n1", text: "全局依赖用 pnpm", createdAt: 1000 },
  { id: "n2", text: "全局依赖使用 pnpm（重复）", createdAt: 2000 },
  { id: "n3", text: "shell 是 /bin/zsh", createdAt: 3000 },
];

const MERGED: Note[] = [
  { id: "n1", text: "全局依赖用 pnpm", createdAt: 1000 },
  { id: "n3", text: "默认 shell 是 /bin/zsh", createdAt: 3000 },
];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), "zen-memory-test-"));
  state.completeOnce.mockReset();
  state.listProviders.mockReset();
  state.listProviders.mockResolvedValue([{
    id: "provider-1", enabled: true,
    models: [{ id: "model-1", enabled: true }],
  }]);
  state.handlers.clear();
});

afterEach(() => {
  rmSync(state.dir, { recursive: true, force: true });
});

describe("长期记忆追加与写入保护", () => {
  it.each(["user", "device"] as const)("%s 读取失败时聊天可降级，写入不得覆盖损坏原件", async (scope) => {
    const path = join(state.dir, scope + ".json");
    for (const raw of ['{"notes":[', '{"notes":"bad"}', '{"notes":[null]}']) {
      writeFileSync(path, raw);
      await expect(readMemorySnapshot()).resolves.toBeDefined();
      await expect(appendMemoryNote(scope, "新备注")).rejects.toThrow();
      await expect(removeMemoryNote(scope, "n1")).rejects.toThrow();
      await expect(applyMemoryConsolidation(scope, MERGED)).rejects.toThrow();
      if (scope === "device") await expect(collectDeviceMemory()).rejects.toThrow();
      expect(readFileSync(path, "utf8")).toBe(raw);
    }
  });

  it("设备快照缺失时初始化并真正保存备注，空内容返回失败", async () => {
    await expect(appendMemoryNote("user", "  ")).rejects.toThrow();
    await appendMemoryNote("device", "使用 pnpm", "tool");
    expect((await readMemorySnapshot()).device?.notes).toMatchObject([{ text: "使用 pnpm", category: "tool" }]);
  });

  it("并发追加不互相覆盖，写入后无临时文件", async () => {
    await Promise.all(NOTES.map(note => appendMemoryNote("user", note.text)));
    expect(readUserNotes().map(note => note.text).sort()).toEqual(NOTES.map(note => note.text).sort());
    expect(readdirSync(state.dir)).toEqual(["user.json"]);
  });

  it("旧设备快照尚无 notes 时仍可保留原信息并追加", async () => {
    writeFileSync(join(state.dir, "device.json"), JSON.stringify({ collectedAt: 123, tools: { node: "/test/node" } }));
    const result = await appendMemoryNote("device", "环境备注");
    expect(result.device).toMatchObject({ collectedAt: 123, tools: { node: "/test/node" }, notes: [{ text: "环境备注" }] });
  });
});

describe("consolidateMemory 预览与失败安全", () => {
  it("未指定或禁用的模型不调用补全，也不修改记忆", async () => {
    writeUserNotes(NOTES);
    expect((await consolidateMemory("user", "", "model-1")).ok).toBe(false);
    expect((await consolidateMemory("user", "provider-1", "disabled")).ok).toBe(false);
    state.listProviders.mockResolvedValue([{
      id: "provider-1", enabled: false,
      models: [{ id: "model-1", enabled: true }],
    }]);
    expect((await consolidateMemory("user", "provider-1", "model-1")).ok).toBe(false);
    expect(state.completeOnce).not.toHaveBeenCalled();
    expect(readUserNotes()).toEqual(NOTES);
  });

  it("相同模型 ID 可由不同供应商分别选中，且错误供应商不会调用模型", async () => {
    writeUserNotes(NOTES);
    state.listProviders.mockResolvedValue([
      { id: "provider-1", enabled: true, models: [{ id: "model-1", enabled: true }] },
      { id: "provider-2", enabled: true, models: [{ id: "model-1", enabled: true }] },
    ]);
    expect((await consolidateMemory("user", "missing", "model-1")).ok).toBe(false);
    expect(state.completeOnce).not.toHaveBeenCalled();
    state.completeOnce.mockResolvedValue(JSON.stringify(MERGED));
    expect((await consolidateMemory("user", "provider-2", "model-1")).ok).toBe(true);
    expect(state.completeOnce).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      providerId: "provider-2", modelId: "model-1",
    }));
    expect(readUserNotes()).toEqual(NOTES);
  });

  it("模型返回合并结果：返回 before/after/changedCount，且不落盘", async () => {
    writeUserNotes(NOTES);
    // 模型输出带 Markdown 围栏也应可解析
    state.completeOnce.mockResolvedValue(`\`\`\`json\n${JSON.stringify(MERGED)}\n\`\`\``);

    const result = await consolidateMemory("user", "provider-1", "model-1");

    expect(result.ok).toBe(true);
    expect(result.scope).toBe("user");
    expect(result.before).toHaveLength(3);
    expect(result.after.map((note) => note.text)).toEqual([
      "全局依赖用 pnpm",
      "默认 shell 是 /bin/zsh",
    ]);
    // before 中 2 条被移除/改写 + after 中 1 条改写
    expect(result.changedCount).toBe(3);
    // 落盘文件保持原样
    expect(readUserNotes()).toHaveLength(3);
    // 推理模型默认档会烧尽输出预算（Unexpected end of JSON input 根因）：
    // 补全必须降最低推理档 + 放宽超时（与 commit 生成同款参数）
    expect(state.completeOnce).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        maxTokens: 8192,
        reasoningEffort: "lowest",
        timeoutMs: 180_000,
        providerId: "provider-1",
        modelId: "model-1",
      }),
    );
  });

  it("模型调用失败：返回 {ok:false, error}，原始数据不动", async () => {
    writeUserNotes(NOTES);
    state.completeOnce.mockRejectedValue(new Error("模型未返回文本内容"));

    const result = await consolidateMemory("user", "provider-1", "model-1");

    expect(result.ok).toBe(false);
    expect(result.error).toContain("模型未返回文本内容");
    expect(readUserNotes()).toHaveLength(3);
  });

  it("模型输出非法 JSON：返回 {ok:false, error}，原始数据不动", async () => {
    writeUserNotes(NOTES);
    state.completeOnce.mockResolvedValue("这不是 JSON");

    const result = await consolidateMemory("user", "provider-1", "model-1");

    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    expect(readUserNotes()).toHaveLength(3);
  });

  it("模型输出被截断的 JSON（Unexpected end of JSON input 场景）：错误可读可行动，原始数据不动", async () => {
    writeUserNotes(NOTES);
    // 推理模型烧尽输出预算时 finish_reason=length，JSON 在数组中途被切断
    state.completeOnce.mockResolvedValue(
      '[{"id":"n1","text":"全局依赖用 pnpm","createdAt":1000},{"id":"n3","text":"默认 sh',
    );

    const result = await consolidateMemory("user", "provider-1", "model-1");

    expect(result.ok).toBe(false);
    // 不再透传裸的 "Unexpected end of JSON input"，而是可读的截断提示
    expect(result.error).toContain("完整 JSON");
    expect(result.error).toContain("截断");
    expect(result.error).not.toContain("Unexpected end");
    expect(readUserNotes()).toHaveLength(3);
  });

  it("模型清空了全部条目：视为失败，不允许误删", async () => {
    writeUserNotes(NOTES);
    state.completeOnce.mockResolvedValue("[]");

    const result = await consolidateMemory("user", "provider-1", "model-1");

    expect(result.ok).toBe(false);
    expect(readUserNotes()).toHaveLength(3);
  });

  it("模型先输出说明再给围栏 JSON：仍能解析，createdAt 按 id 回填", async () => {
    writeUserNotes(NOTES);
    // 复现真实报错形态：模型先写「Let me organize these notes.」再给 JSON
    state.completeOnce.mockResolvedValue(
      'Let me organize these notes. I need to merge duplicates.\n```json\n' +
        '[{"id":"n1","text":"全局依赖用 pnpm"},{"id":"n3","text":"默认 shell 是 /bin/zsh"}]\n```',
    );

    const result = await consolidateMemory("user", "provider-1", "model-1");

    expect(result.ok).toBe(true);
    expect(result.after.map((note) => note.text)).toEqual([
      "全局依赖用 pnpm",
      "默认 shell 是 /bin/zsh",
    ]);
    // 紧凑输出不带 createdAt：按 id 沿用输入（列表时序稳定），不是解析时刻
    expect(result.after.map((note) => note.createdAt)).toEqual([1000, 3000]);
    expect(readUserNotes()).toHaveLength(3);
  });

  it("说明文字里先出现未闭合的 {…} 片段：仍能定位到后面完整的 JSON 数组", async () => {
    writeUserNotes(NOTES);
    state.completeOnce.mockResolvedValue(
      '每条记录形如 {id, text}（示意），整理结果如下：\n[{"id":"n1","text":"全局依赖用 pnpm"}]',
    );

    const result = await consolidateMemory("user", "provider-1", "model-1");

    expect(result.ok).toBe(true);
    expect(result.after.map((note) => note.text)).toEqual(["全局依赖用 pnpm"]);
  });

  it("备注超过单批上限时自动分批调用，合并结果按文本去重", async () => {
    // 单条文本上限 500 字（normalizeNotes），20 条合计 1 万字 > 单批 6000 上限
    const many: Note[] = Array.from({ length: 20 }, (_, index) => ({
      id: `m${index}`,
      text: `${index}-${"字".repeat(498)}`,
      createdAt: index + 1,
    }));
    writeUserNotes(many);
    // 每批原样回显（模拟模型保留条目）
    state.completeOnce.mockImplementation(async (prompt: string) => {
      const payload = JSON.parse(prompt.slice(prompt.indexOf("["))) as Array<{
        id: string;
        text: string;
      }>;
      return JSON.stringify(payload);
    });

    const result = await consolidateMemory("user", "provider-1", "model-1");

    expect(result.ok).toBe(true);
    expect(state.completeOnce.mock.calls.length).toBeGreaterThan(1);
    expect(result.after).toHaveLength(20);
    expect(result.after.map((note) => note.createdAt)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
  });

  it("该域无备注：直接返回无变化，不调用模型", async () => {
    const result = await consolidateMemory("user", "provider-1", "model-1");

    expect(result.ok).toBe(true);
    expect(result.changedCount).toBe(0);
    expect(state.completeOnce).not.toHaveBeenCalled();
  });
});

describe("applyMemoryConsolidation 原子写回", () => {
  it("user 域写回合并结果，且不残留临时文件", async () => {
    writeUserNotes(NOTES);

    const snapshot = await applyMemoryConsolidation("user", MERGED);

    expect(snapshot.user.notes.map((note) => note.text)).toEqual([
      "全局依赖用 pnpm",
      "默认 shell 是 /bin/zsh",
    ]);
    expect(readdirSync(state.dir).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("device 域只替换 notes，快照其余字段保持不变", async () => {
    writeFileSync(
      join(state.dir, "device.json"),
      JSON.stringify({
        collectedAt: 123,
        platform: "darwin",
        arch: "arm64",
        home: "/Users/t",
        shell: "/bin/zsh",
        locale: "zh-CN",
        timezone: "Asia/Shanghai",
        tools: { node: "/usr/bin/node" },
        notes: NOTES,
      }),
      "utf8",
    );

    const snapshot = await applyMemoryConsolidation("device", MERGED);

    expect(snapshot.device?.notes).toHaveLength(2);
    expect(snapshot.device?.collectedAt).toBe(123);
    expect(snapshot.device?.tools).toEqual({ node: "/usr/bin/node" });
    expect(readdirSync(state.dir).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("非法条目（空文本）在写回前被清洗掉", async () => {
    writeUserNotes(NOTES);

    const snapshot = await applyMemoryConsolidation("user", [
      ...MERGED,
      { id: "bad", text: "   ", createdAt: 1 },
    ]);

    expect(snapshot.user.notes).toHaveLength(2);
  });
});

describe("记忆整固 IPC 边界", () => {
  it("memory:consolidate-preview 非法 scope 返回 {ok:false}，不 reject", async () => {
    registerMemoryIpc();
    const handler = state.handlers.get("memory:consolidate-preview");
    expect(handler).toBeTruthy();

    const result = (await handler?.(null, "workspace")) as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toBe("invalid scope");
  });

  it("memory:apply 非法 notes（非数组）不落盘，返回当前快照", async () => {
    writeUserNotes(NOTES);
    registerMemoryIpc();
    const handler = state.handlers.get("memory:apply");
    expect(handler).toBeTruthy();

    const snapshot = (await handler?.(null, "user", "not-an-array")) as {
      user: { notes: Note[] };
    };
    expect(snapshot.user.notes).toHaveLength(3);
    expect(readUserNotes()).toHaveLength(3);
  });

  it("IPC 正常链路：consolidate-preview → apply 完成整固", async () => {
    writeUserNotes(NOTES);
    state.completeOnce.mockResolvedValue(JSON.stringify(MERGED));
    registerMemoryIpc();

    const preview = (await state.handlers.get("memory:consolidate-preview")?.(null, "user", "provider-1", "model-1")) as {
      ok: boolean;
      after: Note[];
    };
    expect(preview.ok).toBe(true);

    const snapshot = (await state.handlers.get("memory:apply")?.(null, "user", preview.after)) as {
      user: { notes: Note[] };
    };
    expect(snapshot.user.notes.map((note) => note.text)).toEqual([
      "全局依赖用 pnpm",
      "默认 shell 是 /bin/zsh",
    ]);
  });
});
