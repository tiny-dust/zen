import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ dir: "", facts: [] as Array<{ id: string; kind: string; text: string }> }));

vi.mock("./zen-dir", () => ({ zenMemoryDir: () => state.dir }));
vi.mock("./model-api", () => ({ completeOnce: vi.fn() }));
vi.mock("./memory-conversations", () => ({
  listConversationMemory: vi.fn(async () => ({ episodes: [], facts: state.facts })),
  upsertConversationFact: vi.fn(async (input: { id: string; kind: string; text: string }) => {
    state.facts = [...state.facts.filter((fact) => fact.id !== input.id), { id: input.id, kind: input.kind, text: input.text }];
    return { episodes: [], facts: state.facts };
  }),
}));

import { mergeNotesIntoFacts } from "./memory-merge";
import { readMemoryNotes, readUserMemory, writeDeviceMemory, writeUserMemory } from "./memory";

import type { DeviceMemory } from "@vela/shared";

beforeAll(() => {
  state.dir = mkdtempSync(join(tmpdir(), "zen-memory-merge-"));
});
afterAll(() => {
  rmSync(state.dir, { recursive: true, force: true });
});
beforeEach(async () => {
  state.facts = [];
  await writeUserMemory({ notes: [] });
  await writeDeviceMemory({
    collectedAt: 1, platform: "darwin", arch: "arm64", home: "/tmp", shell: "/bin/zsh",
    locale: "zh-CN", timezone: "Asia/Shanghai", tools: {}, notes: [],
  } as DeviceMemory);
});

describe("把备注逐条并入关于我", () => {
  it("按文案推断种类，设备备注带「仅此设备」前缀", async () => {
    await writeUserMemory({ notes: [
      { id: "u1", text: "偏好中文回复", createdAt: 1 },
      { id: "u2", text: "发布前必须先确认", createdAt: 2 },
    ] });
    await writeDeviceMemory({
      collectedAt: 1, platform: "darwin", arch: "arm64", home: "/tmp", shell: "/bin/zsh",
      locale: "zh-CN", timezone: "Asia/Shanghai", tools: {},
      notes: [{ id: "d1", text: "本机项目统一用 pnpm", createdAt: 3, category: "tool" }],
    } as DeviceMemory);

    const list = await mergeNotesIntoFacts();

    expect(list.facts.map((fact) => [fact.id, fact.kind, fact.text])).toEqual([
      ["note-u1", "preference", "偏好中文回复"],
      ["note-u2", "note", "发布前必须先确认"],
      ["note-d1", "note", "仅此设备：本机项目统一用 pnpm"],
    ]);
    // 搬完从原备注移除，避免同一信息注入两遍
    expect(await readMemoryNotes("user")).toHaveLength(0);
    expect(await readMemoryNotes("device")).toHaveLength(0);
  });

  it("幂等：重复执行不产生副本", async () => {
    await writeUserMemory({ notes: [{ id: "u1", text: "偏好中文回复", createdAt: 1 }] });
    await mergeNotesIntoFacts();
    await mergeNotesIntoFacts();
    const facts = (await import("./memory-conversations")).listConversationMemory;
    void facts;
    expect(state.facts).toHaveLength(1);
  });

  it("写入失败时不删除原备注", async () => {
    await writeUserMemory({ notes: [{ id: "u1", text: "偏好中文回复", createdAt: 1 }] });
    const conversations = await import("./memory-conversations");
    const spy = vi.spyOn(conversations, "upsertConversationFact").mockRejectedValueOnce(new Error("disk full"));
    await expect(mergeNotesIntoFacts()).rejects.toThrow("disk full");
    expect((await readUserMemory()).notes).toHaveLength(1);
    spy.mockRestore();
  });
});
